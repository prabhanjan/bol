// Dictation: hold a key, speak, let go, and the words land in whatever app you were in.
//
// The Mac holds fn (src/swift/dictation/); Windows has no fn, so it is a key that types nothing on its own
// — Right Ctrl by default. Nothing here goes near the model: speech becomes text and the text is delivered.
// That is the whole point of it, and why dictating costs nothing against the Claude plan.

import { clipboard } from 'electron'
import { appendFile } from 'node:fs/promises'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { logCapture } from './captures'
import { accessToken, forgetCachedLogin } from './claude-auth'
import { gatesFrom, type Config } from './config'
import type { Control } from './control'
import { deliverText } from './deliver'
import { correct } from './dictionary'
import { tidied } from './tidy'
import { HERE } from './here'
import { DICTATION_KEYS } from './keys'
import { log } from './log'
import { DICTATION_FILE } from './paths'
import { route, type Capture } from './router'
import { ClaudeSpeechToTextSession } from './stt-claude'
import { VoiceActivity } from './voice-activity'

/** Let the held key come back up before sending Ctrl+V, or the paste inherits it. */
const SETTLE_MS = 140
/** How long to wait for the recognizer's last words after the key is released. */
const FLUSH_TIMEOUT_MS = 2_500

export type DictationPhase = 'idle' | 'listening' | 'working' | 'error'

export class Dictation {
	private watcher: ChildProcessWithoutNullStreams | null = null
	private session: ClaudeSpeechToTextSession | null = null
	private heldAt = 0
	private heard = { final: '', interim: '' }
	private isDelivering = false
	/** How much of the hold held speech. A key brushed against is a key nobody spoke into. */
	private activity = new VoiceActivity()

	constructor(
		private options: {
			control: Control
			config: () => Config
			/** Something else is using the microphone (the voice bar), so dictation stays out of the way. */
			isMicrophoneBusy: () => boolean
			onPhase: (state: { phase: DictationPhase; text: string; message?: string }) => void
			startCapture: () => void
			stopCapture: () => void
		},
	) {}

	get isActive(): boolean {
		return this.session != null || this.isDelivering
	}

	// The held key ──────────────────────────────────────────────────────────────

	start() {
		this.stop()
		const config = this.options.config()
		if (!config.isDictationEnabled) return
		const key = DICTATION_KEYS[config.dictationKey]
		if (key == null) {
			log({ msg: `dictation: no key called ${config.dictationKey}` })
			return
		}
		const child = spawn(
			'powershell.exe',
			[
				'-NoProfile',
				'-NonInteractive',
				'-ExecutionPolicy',
				'Bypass',
				'-File',
				join(HERE, 'dictation-hotkey.ps1'),
				'-VirtualKey',
				String(key.code),
				'-ParentId',
				String(process.pid),
			],
			{ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
		) as ChildProcessWithoutNullStreams
		this.watcher = child
		createInterface({ input: child.stdout }).on('line', (line) => {
			if (line.trim() === 'down') void this.held()
			else if (line.trim() === 'up') void this.released()
			else if (line.trim() === 'cancel') this.abandon()
		})
		createInterface({ input: child.stderr }).on('line', (line) => log({ msg: `dictation watcher: ${line}` }))
		child.on('exit', (code) => {
			if (this.watcher === child) this.watcher = null
			log({ msg: `dictation: watcher stopped (code ${code})` })
		})
		child.on('error', (error) => log({ msg: `dictation: watcher could not start (${error.message})` }))
		log({ msg: `dictation: hold ${key.title}` })
	}

	stop() {
		const child = this.watcher
		this.watcher = null
		child?.stdin.end()
		child?.kill()
		this.session?.cancel()
		this.session = null
	}

	/** After a settings change: pick up the new key, or stop watching if it was turned off. */
	restart() {
		this.start()
	}

	// Listening ─────────────────────────────────────────────────────────────────

	private async held() {
		if (this.isActive || this.options.isMicrophoneBusy()) return
		this.heldAt = Date.now()
		this.heard = { final: '', interim: '' }
		this.activity = new VoiceActivity()
		const token = await accessToken({ isUserAction: true })
		// Let go during the token fetch: nothing was said, so there is nothing to do.
		if (this.heldAt === 0) return
		if (token == null) {
			this.options.onPhase({ phase: 'error', text: '', message: 'Sign in to Claude Code to dictate.' })
			return
		}
		const session = new ClaudeSpeechToTextSession({
			terms: this.options.config().dictionary.map((entry) => entry.to),
			onTranscript: ({ text, isFinal }) => {
				if (isFinal) {
					this.heard.final = [this.heard.final, text].filter((part) => part !== '').join(' ')
					this.heard.interim = ''
				} else {
					this.heard.interim = text
				}
				this.options.onPhase({ phase: 'listening', text: this.spoken() })
			},
			onError: ({ message, isUnauthorized }) => {
				if (isUnauthorized) forgetCachedLogin()
				log({ msg: `dictation stt: ${message}` })
				this.options.onPhase({ phase: 'error', text: '', message })
			},
			onFinished: () => void this.deliverWhatWasHeard(),
		})
		this.session = session
		this.options.onPhase({ phase: 'listening', text: '' })
		this.options.startCapture()
		session.start({ token })
	}

	private spoken(): string {
		const said = [this.heard.final, this.heard.interim]
			.filter((part) => part !== '')
			.join(' ')
			.trim()
		// The same list the bar uses, applied where the words are assembled rather than where they are
		// delivered, so the pill shows what will actually be typed.
		return correct({ text: said, entries: this.options.config().dictionary })
	}

	/** The key turned out to be part of a shortcut: throw the utterance away without typing anything. */
	private abandon() {
		if (this.session == null) return
		this.heldAt = 0
		this.options.stopCapture()
		this.session.cancel()
		this.session = null
		this.heard = { final: '', interim: '' }
		this.options.onPhase({ phase: 'idle', text: '' })
	}

	private async released() {
		const heldFor = this.heldAt === 0 ? 0 : Date.now() - this.heldAt
		this.heldAt = 0
		if (this.session == null) return
		this.options.stopCapture()
		// A tap is not someone starting to talk.
		if (heldFor < this.options.config().dictationMinimumHoldMs) {
			this.session.cancel()
			this.session = null
			this.options.onPhase({ phase: 'idle', text: '' })
			return
		}
		this.options.onPhase({ phase: 'working', text: this.spoken() })
		this.session.flush()
		const session = this.session
		setTimeout(() => {
			if (this.session === session) void this.deliverWhatWasHeard()
		}, FLUSH_TIMEOUT_MS)
	}

	// Delivery ──────────────────────────────────────────────────────────────────

	private async deliverWhatWasHeard() {
		if (this.session == null || this.isDelivering) return
		const text = this.spoken()
		this.session.cancel()
		this.session = null
		this.heard = { final: '', interim: '' }
		// Holding the key is already the choice, so dictation is what this capture was started for; the
		// router is here to throw away the holds nobody spoke into (see router.ts).
		const speech = this.activity.measure()
		const capture: Capture = {
			text,
			capturedMs: speech.capturedMs,
			voicedMs: speech.voicedMs,
			longestRunMs: speech.longestRunMs,
			startedAs: 'dictate',
		}
		const config = this.options.config()
		// No commands here: a hold is already a decision, and `startedAs` settles it before the phrases are
		// looked at, so there is nothing for a list to do but cost a file read.
		const decision = route({ capture, gates: gatesFrom({ config }), defaultRoute: 'dictate', commands: [] })
		logCapture({ capture, decision, source: 'dictation', speech })
		if (decision.route !== 'dictate') {
			log({ msg: `dictation: nothing typed (${decision.reason})` })
			this.options.onPhase({ phase: 'idle', text: '' })
			return
		}
		this.isDelivering = true
		this.options.onPhase({ phase: 'working', text: decision.text })
		// The pill is already up and saying working, so the wait has somewhere to show. Nothing is on its way
		// anywhere yet: the clipboard write is below.
		const spoken = await tidied({
			text: decision.text,
			isEnabled: config.isTidyEnabled,
			instruction: config.tidyInstruction,
		})
		if (spoken !== decision.text) this.options.onPhase({ phase: 'working', text: spoken })
		try {
			await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
			// The hold already put the keyboard where it belongs, so the old clipboard goes back afterwards.
			await deliverText({
				text: spoken,
				control: this.options.control,
				delivery: config.dictationDelivery,
				keepsClipboard: false,
			})
			void appendFile(
				DICTATION_FILE,
				JSON.stringify({ at: new Date().toISOString(), text: spoken }) + '\n',
			).catch(() => {})
			log({ msg: `dictated: ${spoken}` })
			this.options.onPhase({ phase: 'idle', text: spoken })
		} catch (e) {
			log({ msg: `dictation: delivery failed (${e})` })
			this.options.onPhase({
				phase: 'error',
				text: spoken,
				message: 'Bol could not type that. It is on the clipboard.',
			})
			clipboard.writeText(spoken)
		} finally {
			this.isDelivering = false
		}
	}

	/** PCM from the window, while dictation is the one listening. */
	acceptPcm({ pcm }: { pcm: Buffer }): boolean {
		if (this.session == null) return false
		this.activity.push({ pcm })
		this.session.send({ pcm })
		return true
	}
}
