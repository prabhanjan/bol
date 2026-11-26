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

export type Transcript = { text: string; isFinal: boolean }

type Handlers = {
	onTranscript: (transcript: Transcript) => void
	/** Why listening failed, worded for the user. */
	onError: (problem: { message: string; isUnauthorized: boolean }) => void
	/** Called once, after flush() produced its final text (or it failed). */
	onFinished: () => void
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

	constructor(private handlers: Handlers) {}

	start({ token }: { token: string }) {
		if (this.phase !== 'idle') return
		this.phase = 'streaming'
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
				'x-config-keyterms': KEY_TERMS.map((term) => term.replaceAll(',', ' '))
					.join(',')
					.slice(0, 1024),
			},
		})
		this.socket = socket
		socket.on('open', () => {
			log({ msg: 'stt: connected' })
			this.sendText({ text: KEEP_ALIVE })
			this.keepAlive = setInterval(() => this.sendText({ text: KEEP_ALIVE }), KEEP_ALIVE_MS)
		})
		socket.on('message', (data) => this.handle({ message: data.toString() }))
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
		socket.on('error', (error) => {
			if (this.phase === 'streaming') {
				this.report({ message: `Listening failed: ${error.message}`, isUnauthorized: false })
			}
			this.finish()
		})
		socket.on('close', () => this.finish())
	}

	/** PCM straight from the renderer's capture worklet. */
	send({ pcm }: { pcm: Buffer }) {
		if (this.phase !== 'streaming' || this.socket?.readyState !== WebSocket.OPEN) return
		this.socket.send(pcm)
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
					this.handlers.onTranscript({ text, isFinal: false })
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
		this.handlers.onTranscript({ text, isFinal: true })
	}

	private finish() {
		if (this.phase === 'finished') return
		this.phase = 'finished'
		this.emitPendingAsFinal()
		this.teardown()
		this.handlers.onFinished()
	}

	private teardown() {
		if (this.keepAlive != null) clearInterval(this.keepAlive)
		if (this.flushTimer != null) clearTimeout(this.flushTimer)
		this.keepAlive = null
		this.flushTimer = null
		const socket = this.socket
		this.socket = null
		socket?.removeAllListeners()
		socket?.close()
	}

	/** One report per session: a rejected upgrade also fails the socket. */
	private report(problem: { message: string; isUnauthorized: boolean }) {
		if (this.hasReportedError) return
		this.hasReportedError = true
		this.handlers.onError(problem)
	}
}
