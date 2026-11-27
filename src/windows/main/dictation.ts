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
/** Give the pasted text a moment to arrive before putting the old clipboard back. */
const CLIPBOARD_RESTORE_MS = 400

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
		return [this.heard.final, this.heard.interim]
			.filter((part) => part !== '')
			.join(' ')
			.trim()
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
		const spoken = decision.text
		this.isDelivering = true
		this.options.onPhase({ phase: 'working', text: spoken })
		try {
			await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
			await this.deliver({ text: spoken })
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

	/**
	 * Through the clipboard and Ctrl+V, which is instant and works in every app, with the old clipboard put
	 * back afterwards — or typed out, for people who would rather Bol never touched the clipboard.
	 */
	private async deliver({ text }: { text: string }) {
		if (this.options.config().dictationDelivery === 'type') {
			const typed = await this.options.control.run({ action: { name: 'type', text } })
			if (typed.isError) throw new Error(typed.text)
			return
		}
		const kept = await clipboard.readText()
		clipboard.writeText(text)
		const pasted = await this.options.control.run({
			action: { name: 'key', text: 'ctrl+v' },
		})
		setTimeout(() => {
			// Only put the old clipboard back if nothing else has claimed it since.
			void Promise.resolve(clipboard.readText()).then((now) => {
				if (now === text) clipboard.writeText(kept)
			})
		}, CLIPBOARD_RESTORE_MS)
		if (pasted.isError) throw new Error(pasted.text)
	}

	/** PCM from the window, while dictation is the one listening. */
	acceptPcm({ pcm }: { pcm: Buffer }): boolean {
		if (this.session == null) return false
		this.activity.push({ pcm })
		this.session.send({ pcm })
		return true
	}
}
