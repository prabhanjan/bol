// Listening with Claude: the speech-to-text WebSocket behind Claude Code's /voice, authenticated with the
// subscription OAuth token. Live interim text, any language. A port of
// src/swift/speech-to-text/providers/claude-speech-to-text.swift.
//
// It lives in the main process because the browser WebSocket cannot set request headers and this endpoint
// needs an Authorization one. The renderer captures the microphone and posts PCM here.

import { WebSocket } from 'ws'
import { log } from './log'

const ENDPOINT = 'wss://api.anthropic.com/api/ws/speech_to_text/voice_stream'
const KEEP_ALIVE = '{"type":"KeepAlive"}'
const KEEP_ALIVE_MS = 8_000
/** How long to wait for the server's last words after asking it to close. */
const FLUSH_TIMEOUT_MS = 2_000
/**
 * How many times to try opening the socket. More than one because of what sits between Bol and the
 * internet on a Windows PC: antivirus products inspect HTTPS by terminating it themselves and presenting
 * a certificate of their own, and they do it to *some* connections, not all — a measured run against this
 * endpoint had roughly half the handshakes intercepted and half untouched, minute by minute. One failure
 * is therefore not an answer about whether listening can work, only about that one socket.
 */
const MAX_ATTEMPTS = 3
/**
 * Errors worth another socket. All of them say the chain could not be verified, which is what inspection
 * looks like from here; none of them says the endpoint turned Bol away, which retrying cannot fix.
 */
const WORTH_RETRYING = new Set([
	'SELF_SIGNED_CERT_IN_CHAIN',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'CERT_UNTRUSTED',
	'ECONNRESET',
	'ETIMEDOUT',
	'EPIPE',
])
/**
 * Thirty seconds of 16 kHz mono 16-bit audio (under 1 MB). The microphone is live before the socket is,
 * so what is said in between is held rather than dropped. It was three seconds, and the log showed
 * connections taking 5 to 13 seconds whenever the login had to be renewed or a handshake retried: every
 * one of those captures lost its opening words. Capped, because a socket that never opens must not grow
 * without end.
 */
const MAX_QUEUED_BYTES = 16_000 * 2 * 30

export function isWorthRetrying({ error }: { error: Error & { code?: string } }): boolean {
	if (error.code != null && WORTH_RETRYING.has(error.code)) return true
	// `ws` wraps the handshake failure, so the code is sometimes only in the words.
	return /certificate|self.signed|unable to verify/i.test(error.message)
}

/** What to say about a failure, for someone who did not ask to know what a certificate chain is. */
export function wording({ error }: { error: Error & { code?: string } }): string {
	if (!isWorthRetrying({ error })) return `Listening failed: ${error.message}`
	return 'Listening failed: something on this PC is inspecting the connection. Allow api.anthropic.com in its HTTPS scanning.'
}

/** The header's own limit. */
const KEY_TERMS_LIMIT = 1024

/** Words the recognizer should expect, as Constants.speechKeyterms does on the Mac. */
const KEY_TERMS = [
	'Bol',
	'Claude',
	'Claude Code',
	'Anthropic',
	'MCP',
	'repo',
	'commit',
	'pull request',
	'terminal',
	'PowerShell',
	'Windows',
	'File Explorer',
	'Chrome',
	'VS Code',
]

/**
 * What to tell the recognizer to expect, as the header wants it. The caller's own words come first and the
 * built-in list fills what is left: a name it has never heard is exactly what this is for, and the limit
 * is real. "Prabhanjan" came back as "Provincian" while this list was only ever the fifteen below -- no
 * replacement afterwards can mend that, because the right word was never in the running.
 *
 * Terms are dropped whole rather than cut short. Half a name is worse than no name: it is a word the
 * recognizer will now expect and nobody will ever say.
 */
export function keyterms({ extra }: { extra: string[] }): string {
	const seen = new Set<string>()
	const kept: string[] = []
	let length = 0
	for (const term of [...extra, ...KEY_TERMS]) {
		// The header is comma-separated, so a comma inside a term would split it into two of them.
		const clean = term.replaceAll(',', ' ').replace(/\s+/g, ' ').trim()
		if (clean === '') continue
		const key = clean.toLowerCase()
		if (seen.has(key)) continue
		const cost = clean.length + (kept.length === 0 ? 0 : 1)
		if (length + cost > KEY_TERMS_LIMIT) continue
		seen.add(key)
		kept.push(clean)
		length += cost
	}
	return kept.join(',')
}

/**
 * Close a socket this session is done with, whatever state it is in. ws aborts a socket that is still
 * connecting by emitting 'error' on the spot, from inside close() -- and with its listeners already
 * removed, an 'error' with nobody listening is an uncaught exception, which Electron shows as a crash
 * dialog. That is what cancelling a capture whose recognizer had not connected yet did. So the listeners
 * go, and a silent one takes their place.
 */
export function discard({ socket }: { socket: WebSocket }) {
	socket.removeAllListeners()
	socket.on('error', () => {})
	socket.terminate()
}

export type Transcript = { text: string; isFinal: boolean }

type Options = {
	onTranscript: (transcript: Transcript) => void
	/** Why listening failed, worded for the user. */
	onError: (problem: { message: string; isUnauthorized: boolean }) => void
	/** Called once, after flush() produced its final text (or it failed). */
	onFinished: () => void
	/** Words this capture should expect on top of the built-in ones: the dictionary's (dictionary.ts). */
	terms?: string[]
}

/** One utterance. Audio in is 16 kHz mono signed 16-bit PCM. */
export class ClaudeSpeechToTextSession {
	private phase: 'idle' | 'streaming' | 'closing' | 'finished' = 'idle'
	private socket: WebSocket | null = null
	private keepAlive: NodeJS.Timeout | null = null
	private flushTimer: NodeJS.Timeout | null = null
	/** Interim text of the current segment, not yet confirmed final. */
	private pending = ''
	private hasReportedError = false
	/** How many sockets this session has opened, including the one in hand. */
	private attempts = 0
	/** Audio spoken before the socket was ready, oldest first. */
	private queued: Buffer[] = []
	private queuedBytes = 0

	constructor(private options: Options) {}

	start({ token }: { token: string }) {
		if (this.phase !== 'idle') return
		this.phase = 'streaming'
		this.open({ token })
	}

	private open({ token }: { token: string }) {
		this.attempts++
		const url = new URL(ENDPOINT)
		for (const [key, value] of Object.entries({
			encoding: 'linear16',
			sample_rate: '16000',
			channels: '1',
			endpointing_ms: '300',
			utterance_end_ms: '1000',
			use_conversation_engine: 'true',
		})) {
			url.searchParams.set(key, value)
		}
		const socket = new WebSocket(url, {
			headers: {
				authorization: `Bearer ${token}`,
				'x-app': 'cli',
				'user-agent': 'claude-cli/bol (external, cli)',
				'x-config-keyterms': keyterms({ extra: this.options.terms ?? [] }),
			},
		})
		this.socket = socket
		// A socket this session has given up on can still fire; only the one in hand is listened to.
		const isCurrent = () => this.socket === socket
		socket.on('open', () => {
			if (!isCurrent()) return
			log({ msg: `stt: connected${this.attempts > 1 ? ` (attempt ${this.attempts})` : ''}` })
			this.sendText({ text: KEEP_ALIVE })
			this.keepAlive = setInterval(() => this.sendText({ text: KEEP_ALIVE }), KEEP_ALIVE_MS)
			// Whatever was said while this was being opened, in the order it was said.
			for (const chunk of this.queued) socket.send(chunk)
			this.queued = []
			this.queuedBytes = 0
		})
		socket.on('message', (data) => {
			if (isCurrent()) this.handle({ message: data.toString() })
		})
		socket.on('unexpected-response', (_request, response) => {
			log({ msg: `stt: upgrade rejected HTTP ${response.statusCode}` })
			this.report({
				message:
					response.statusCode === 401
						? 'Claude turned the login down. Sign in to Claude Code again.'
						: `Claude could not start listening (HTTP ${response.statusCode}).`,
				isUnauthorized: response.statusCode === 401,
			})
			this.finish()
		})
		socket.on('error', (error: Error & { code?: string }) => {
			if (!isCurrent()) return
			if (this.phase === 'streaming' && this.attempts < MAX_ATTEMPTS && isWorthRetrying({ error })) {
				log({ msg: `stt: ${error.message} — trying again (${this.attempts} of ${MAX_ATTEMPTS})` })
				// Dropped before the next one is opened, so this socket's own close is ignored.
				this.socket = null
				discard({ socket })
				this.open({ token })
				return
			}
			if (this.phase === 'streaming') {
				log({ msg: `stt: ${error.message} (after ${this.attempts})` })
				this.report({ message: wording({ error }), isUnauthorized: false })
			}
			this.finish()
		})
		socket.on('close', () => {
			if (isCurrent()) this.finish()
		})
	}

	/** PCM straight from the renderer's capture worklet. */
	send({ pcm }: { pcm: Buffer }) {
		if (this.phase !== 'streaming') return
		if (this.socket?.readyState === WebSocket.OPEN) {
			this.socket.send(pcm)
			return
		}
		// The microphone is live before the socket is. Hold the words rather than dropping them, and drop
		// the oldest first if this goes on: the end of a sentence is worth more than its beginning.
		this.queued.push(pcm)
		this.queuedBytes += pcm.length
		while (this.queuedBytes > MAX_QUEUED_BYTES) {
			const oldest = this.queued.shift()
			if (oldest == null) break
			this.queuedBytes -= oldest.length
		}
	}

	/** Ask the server to flush the final transcript. */
	flush() {
		switch (this.phase) {
			case 'idle':
				this.finish()
				break
			case 'streaming':
				this.phase = 'closing'
				this.sendText({ text: '{"type":"CloseStream"}' })
				this.flushTimer = setTimeout(() => this.finish(), FLUSH_TIMEOUT_MS)
				break
			default:
				break
		}
	}

	cancel() {
		this.phase = 'finished'
		this.teardown()
	}

	private sendText({ text }: { text: string }) {
		if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(text)
	}

	private handle({ message }: { message: string }) {
		let object: Record<string, unknown>
		try {
			object = JSON.parse(message)
		} catch {
			return
		}
		switch (object['type']) {
			case 'TranscriptText':
			case 'TranscriptInterim': {
				const text = object['data']
				if (typeof text === 'string' && text !== '') {
					this.pending = text
					this.options.onTranscript({ text, isFinal: false })
				}
				break
			}
			case 'TranscriptEndpoint':
				this.emitPendingAsFinal()
				if (this.phase === 'closing') this.finish()
				break
			case 'TranscriptError':
			case 'error': {
				const message =
					(object['description'] as string) ?? (object['message'] as string) ?? 'transcription error'
				log({ msg: `stt: server error ${message}` })
				if (this.phase === 'streaming') this.report({ message, isUnauthorized: false })
				break
			}
			default:
				break // the server's message set is open-ended; the rest carries nothing Bol uses
		}
	}

	private emitPendingAsFinal() {
		if (this.pending === '') return
		const text = this.pending
		this.pending = ''
		this.options.onTranscript({ text, isFinal: true })
	}

	private finish() {
		if (this.phase === 'finished') return
		this.phase = 'finished'
		this.emitPendingAsFinal()
		this.teardown()
		this.options.onFinished()
	}

	private teardown() {
		this.queued = []
		this.queuedBytes = 0
		if (this.keepAlive != null) clearInterval(this.keepAlive)
		if (this.flushTimer != null) clearTimeout(this.flushTimer)
		this.keepAlive = null
		this.flushTimer = null
		const socket = this.socket
		this.socket = null
		if (socket != null) discard({ socket })
	}

	/** One report per session: a rejected upgrade also fails the socket. */
	private report(problem: { message: string; isUnauthorized: boolean }) {
		if (this.hasReportedError) return
		this.hasReportedError = true
		this.options.onError(problem)
	}
}
