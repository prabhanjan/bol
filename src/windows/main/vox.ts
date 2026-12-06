// Speaking with vox: a local text-to-speech tool, kept as a child process this host owns.
//
// vox is its own project (not part of Bol) because a voice is useful to more than one application.
// It is a command line tool: text in, 24 kHz mono signed 16-bit PCM out. Bol spawns it, keeps it for
// as long as speech is wanted, and kills it on quit -- there is no service to install and nothing of
// it survives this process.
//
// Three things decided the shape of this file.
//
// The child lives in main because main is where child processes live, the way control-helper.ps1 and
// the brain do. The audio it produces is played in the renderer, because that is the only place
// Chromium gives an app an audio context. So this file never plays a sound; it turns text into PCM
// and hands the bytes over.
//
// It is kept open rather than spawned per reply. A fresh vox process needs about 740 ms before it can
// say anything -- almost all of it loading the model and the phonemizer's tables, not synthesizing --
// against about 40 ms in a process that is already warm. A reply that takes most of a second to
// begin reads as Bol being slow, so the cost is paid once, on the first reply spoken.
//
// And it is strictly opt-in. The Windows voices behind `speechSynthesis` stay the default and the
// fallback: vox is English-only, so a reply in another language goes to Windows instead, and so does
// every reply if vox is not installed or stops answering. Nobody who has not switched it on ever
// reaches this file.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { log } from './log'
import { which } from './which'

/** What the tool writes, and what the renderer is told to expect. */
export const SAMPLE_RATE = 24000

const MAGIC = 'VOX1'
/** 4 bytes of magic, then two big-endian uint32 lengths. */
const PREFIX_BYTES = 12

/**
 * How long to wait for the `ready` frame. The tool loads a 21 MB model and a set of phonemizer
 * tables before it answers, which is most of a second on a warm disk and can be several on a cold
 * one; past this it is not slow, it is wrong.
 */
const READY_TIMEOUT_MS = 15_000

/**
 * Where to look for the executable when the setting is empty. PATH first, since that is where the
 * tool's own installer puts a shim, then the places a checkout of it would be -- which is what a
 * machine that built it rather than installed it looks like.
 */
function candidates(): string[] {
	const found: string[] = []
	const onPath = which({ command: 'vox' })
	if (onPath != null) found.push(onPath)
	for (const root of [join(homedir(), 'WorkSpace', 'Apps', 'vox'), join(homedir(), 'vox')]) {
		found.push(join(root, 'release', 'vox', 'vox.exe'))
		found.push(join(root, '.venv', 'Scripts', 'vox.exe'))
	}
	return found
}

/** The executable, or null if this PC has not got it. `configured` is the setting, when set. */
export function findVox({ configured }: { configured: string | null }): string | null {
	if (configured != null && configured.trim() !== '') {
		return existsSync(configured) ? configured : null
	}
	return candidates().find((candidate) => existsSync(candidate)) ?? null
}

/**
 * Whether vox should be the one to say this. The model it runs speaks American English and nothing
 * else, and text in another script does not fail -- it comes out as nonsense, which is worse. So
 * anything with a real amount of non-Latin writing in it goes to the Windows voices, which have the
 * languages installed on this PC behind them.
 *
 * Counted over letters only: punctuation, digits and spaces say nothing about language, and a reply
 * that is mostly a file path would otherwise look like whatever its slashes suggest.
 */
export function isEnglishEnough({ text }: { text: string }): boolean {
	const letters = text.match(/\p{L}/gu) ?? []
	if (letters.length === 0) return true
	const latin = letters.filter((letter) => /\p{Script=Latin}/u.test(letter)).length
	return latin / letters.length >= 0.9
}

/**
 * How to spawn it. The tool's own installer puts a `vox.cmd` shim on PATH -- a PyInstaller --onedir
 * build cannot just be copied onto PATH, because its `_internal` folder has to sit beside it -- and
 * Node will not spawn a `.cmd` directly: since the Windows argument-injection fix it refuses with
 * EINVAL. So a shim is run through the command interpreter, and an executable is run as itself.
 *
 * `windowsVerbatimArguments` with the whole command inside one more pair of quotes is cmd's own
 * convention for `/s /c`, and keeps a path with spaces in it intact.
 */
export function spawnArgs({ executable }: { executable: string }): {
	file: string
	args: string[]
	isVerbatim: boolean
} {
	if (/\.(cmd|bat)$/i.test(executable)) {
		return {
			file: process.env['ComSpec'] ?? 'cmd.exe',
			args: ['/d', '/s', '/c', `""${executable}" --serve"`],
			isVerbatim: true,
		}
	}
	return { file: executable, args: ['--serve'], isVerbatim: false }
}

export type Frame = { header: Record<string, unknown>; audio: Buffer }

/**
 * Split whatever has arrived on stdout into whole frames, leaving any partial one for the next chunk.
 *
 * A frame is `VOX1`, the header's length and the audio's length as big-endian uint32s, then the
 * header as JSON and the audio as bytes. Kept a pure function of the bytes so the parsing can be
 * tested without a child process: `isLost` says the stream stopped being frames, which cannot be
 * recovered from -- a parser that went looking for the next `VOX1` would play arbitrary bytes as audio.
 */
export function readFrames({ buffer }: { buffer: Buffer }): { frames: Frame[]; rest: Buffer; isLost: boolean } {
	const frames: Frame[] = []
	let rest = buffer
	while (rest.length >= PREFIX_BYTES) {
		if (rest.subarray(0, 4).toString('ascii') !== MAGIC) return { frames, rest, isLost: true }
		const headerLength = rest.readUInt32BE(4)
		const audioLength = rest.readUInt32BE(8)
		const total = PREFIX_BYTES + headerLength + audioLength
		if (rest.length < total) break
		const headerBytes = rest.subarray(PREFIX_BYTES, PREFIX_BYTES + headerLength)
		const audio = Buffer.from(rest.subarray(PREFIX_BYTES + headerLength, total))
		rest = rest.subarray(total)
		try {
			frames.push({ header: JSON.parse(headerBytes.toString('utf8')) as Record<string, unknown>, audio })
		} catch {
			// A header that is not JSON is one frame lost, not the stream: the lengths still line up.
			log({ msg: 'vox: a frame header was not JSON; ignoring it' })
		}
	}
	return { frames, rest, isLost: false }
}

/** What the child is doing, as much of it as anything outside this file has reason to know. */
export type VoxState = 'loaded' | 'loading' | 'stopped'

/**
 * How the tray says who is about to read a reply. Here rather than in the menu it is shown in, because
 * the pairing of engine and state is the one part of this worth a test: a state only means anything
 * when vox is the chosen engine -- the Windows voices have no child to have one.
 */
export function voiceLabel({ engine, state }: { engine: 'windows' | 'vox'; state: VoxState }): string {
	if (engine !== 'vox') return 'Voice: Windows voices'
	if (state === 'loaded') return 'Voice: vox loaded'
	if (state === 'loading') return 'Voice: vox starting…'
	return 'Voice: vox not started'
}

export type VoxHandlers = {
	/** One piece of the reply, ready to play. Pieces arrive in the order they are to be heard. */
	onAudio: (audio: Buffer) => void
	/** No more audio for this request. */
	onDone: () => void
	/** Worded for the log, not for the user: the caller falls back to Windows rather than showing it. */
	onError: (message: string) => void
}

export class Vox {
	private child: ChildProcessWithoutNullStreams | null = null
	// `ArrayBufferLike`, because a `subarray` of what arrived is what is left over after a frame.
	private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
	private ready = false
	private starting: Promise<boolean> | null = null
	/** The request being spoken. Frames for any other id are stale and dropped. */
	private current: number | null = null
	private handlers: VoxHandlers | null = null
	private nextId = 1
	private described: Record<string, unknown> = {}

	/**
	 * `onChange` is told every time the child comes up or goes away, so whatever shows the state -- the
	 * tray menu -- is drawn again at the moment it changes rather than asked over and over.
	 */
	constructor(
		private readonly executable: string,
		private readonly onChange: () => void = () => {},
	) {}

	get isReady(): boolean {
		return this.ready
	}

	/** Up, on its way up, or not there. */
	get state(): VoxState {
		if (this.ready) return 'loaded'
		if (this.starting != null) return 'loading'
		return 'stopped'
	}

	/**
	 * Whether a request would be taken right now. The caller has to decide who speaks a reply before
	 * it sends the reply, so this answers without doing anything -- `say` can then only fail in the
	 * moment between the two, which is a logged silence rather than a wrong choice.
	 */
	get canSay(): boolean {
		return this.ready && this.child != null && !this.child.stdin.destroyed
	}

	/** What the tool said about itself in its ready frame: voices, sample rate, where its model is. */
	get about(): Record<string, unknown> {
		return this.described
	}

	/**
	 * Start the child and wait for it to be loaded, or say it could not be. Calling this before the
	 * first reply is what keeps that reply from paying the start-up cost; calling it twice is free.
	 */
	async start(): Promise<boolean> {
		if (this.ready) return true
		if (this.starting != null) return this.starting
		this.starting = this.launch().finally(() => {
			this.starting = null
			this.onChange()
		})
		// Said here rather than inside `launch`: until the promise above has settled, `starting` is what
		// makes the state "loading", and a failed start reported before it is cleared would read as one.
		this.onChange()
		return this.starting
	}

	private launch(): Promise<boolean> {
		return new Promise((resolve) => {
			let child: ChildProcessWithoutNullStreams
			try {
				const { file, args, isVerbatim } = spawnArgs({ executable: this.executable })
				child = spawn(file, args, { windowsHide: true, windowsVerbatimArguments: isVerbatim })
			} catch (error) {
				log({ msg: `vox: could not start ${this.executable}: ${String(error)}` })
				resolve(false)
				return
			}
			this.child = child
			this.buffer = Buffer.alloc(0)

			let settled = false
			const settle = (isReady: boolean, why: string) => {
				if (settled) return
				settled = true
				this.ready = isReady
				log({ msg: `vox: ${why}` })
				resolve(isReady)
			}

			const timer = setTimeout(() => {
				settle(false, `no answer in ${READY_TIMEOUT_MS} ms; falling back to the Windows voices`)
				this.stop()
			}, READY_TIMEOUT_MS)

			child.stdout.on('data', (chunk: Buffer) => {
				this.buffer = Buffer.concat([this.buffer, chunk])
				for (const frame of this.drain()) {
					if (frame.header['ready'] === true) {
						clearTimeout(timer)
						this.described = frame.header
						const load = frame.header['load_ms']
						settle(true, `ready in ${String(load)} ms (${this.executable})`)
						continue
					}
					this.dispatch({ frame })
				}
			})

			// The tool keeps stdout for audio alone, so anything here is a message about itself.
			child.stderr.on('data', (chunk: Buffer) => {
				const text = chunk.toString('utf8').trim()
				if (text !== '') log({ msg: `vox: ${text}` })
			})

			child.on('error', (error) => {
				clearTimeout(timer)
				settle(false, `failed: ${error.message}`)
				this.ready = false
			})

			child.on('exit', (code) => {
				clearTimeout(timer)
				this.ready = false
				this.child = null
				// A request in flight when the child goes is a reply nobody is going to hear, so the
				// caller is told rather than left waiting for audio that cannot come.
				if (this.current != null) {
					const handlers = this.handlers
					this.current = null
					this.handlers = null
					handlers?.onError(`vox exited (${String(code)}) mid-reply`)
				}
				settle(false, `exited with ${String(code)}`)
				this.onChange()
			})
		})
	}

	/** The frames in the buffer, and the child shut down if the stream has stopped being frames. */
	private drain(): Frame[] {
		const { frames, rest, isLost } = readFrames({ buffer: this.buffer })
		this.buffer = rest
		if (isLost) {
			log({ msg: 'vox: lost the frame boundary; restarting it' })
			this.stop()
		}
		return frames
	}

	private dispatch({ frame }: { frame: Frame }) {
		const id = typeof frame.header['id'] === 'number' ? frame.header['id'] : null
		// Stale: this is audio for a reply that was interrupted or replaced. The tool has no way to be
		// told to stop part way, and at ~45x real time the rest of it arrives in a few tens of
		// milliseconds anyway -- so the frames are simply dropped rather than played over the next reply.
		if (id == null || id !== this.current) return

		const error = frame.header['error']
		if (typeof error === 'string') {
			const handlers = this.handlers
			this.current = null
			this.handlers = null
			handlers?.onError(error)
			return
		}

		if (frame.header['done'] === true) {
			const handlers = this.handlers
			this.current = null
			this.handlers = null
			handlers?.onDone()
			return
		}

		if (frame.audio.length > 0) this.handlers?.onAudio(frame.audio)
	}

	/**
	 * Say `text`, one piece of audio at a time. Returns false when the tool is not in a state to say
	 * anything, which is the caller's cue to use the Windows voices instead.
	 *
	 * Splitting into sentences happens inside vox, which is also what lets the first sentence play
	 * while the rest is still being made.
	 */
	say({ text, voice, handlers }: { text: string; voice: string; handlers: VoxHandlers }): boolean {
		const child = this.child
		if (!this.ready || child == null || child.stdin.destroyed) return false

		// Whatever was being said is abandoned: its frames are dropped from here on. Whoever asked for
		// it is told, rather than left waiting for a `done` that now belongs to somebody else -- that is
		// what a reply spoken while the Voice pane's sample is pressed would otherwise do to the bar.
		const abandoned = this.handlers
		this.current = this.nextId++
		this.handlers = handlers
		abandoned?.onError('replaced by another request')
		const request = JSON.stringify({ id: this.current, text, voice })
		try {
			child.stdin.write(`${request}\n`)
		} catch (error) {
			log({ msg: `vox: could not send a request: ${String(error)}` })
			this.current = null
			this.handlers = null
			return false
		}
		return true
	}

	/** Stop caring about the reply being spoken. The child keeps its place in the queue and stays warm. */
	forget() {
		this.current = null
		this.handlers = null
	}

	/** Shut the child down. Called on quit, and whenever the stream stops making sense. */
	stop() {
		const child = this.child
		this.child = null
		this.ready = false
		this.current = null
		this.handlers = null
		this.onChange()
		if (child == null) return
		// Bol says so when the brain, the dictation watcher or the control helper goes; this is the only
		// other child it owns, and a stop that left no line was the one shutdown the log did not explain.
		log({ msg: 'vox: stopped' })
		try {
			child.stdin.write('{"op":"quit"}\n')
			child.stdin.end()
		} catch {
			// Already gone; the kill below is the backstop.
		}
		// The quit above is what actually ends it. This is the backstop, and when the child is a shim it
		// kills the interpreter rather than the tool -- which is enough: with its stdin gone the tool
		// reads end-of-file and stops by itself.
		setTimeout(() => {
			if (!child.killed) child.kill()
		}, 500)
	}
}
