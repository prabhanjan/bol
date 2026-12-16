/// <reference lib="dom" />
// The bar: the microphone, the words on screen, and the voice that reads the answer back.
//
// It lives in the window because that is where Chromium puts getUserMedia and the system (SAPI) voices.
// Captured audio goes to the host as 16 kHz mono signed 16-bit PCM, which is what the recognizer wants.

import type { HostEvent, WindowEvent } from '../main/ipc'
import { speakable } from '../main/speakable'

declare global {
	interface Window {
		bol: { onEvent: (handler: (event: HostEvent) => void) => void; send: (event: WindowEvent) => void }
	}
}

const STATUS: Record<string, string> = {
	idle: 'Done',
	listening: 'Listening',
	thinking: 'Working',
	speaking: 'Speaking',
}

const body = document.body
const bar = document.querySelector<HTMLElement>('#bar')!
const statusLabel = document.querySelector<HTMLElement>('#status')!
const hint = document.querySelector<HTMLElement>('#hint')!
const heard = document.querySelector<HTMLElement>('#heard')!
const reply = document.querySelector<HTMLElement>('#reply')!
const activity = document.querySelector<HTMLElement>('#activity')!
const meterBars = [...document.querySelectorAll<HTMLElement>('#meter i')]
const againButton = document.querySelector<HTMLButtonElement>('#again')!
const sendButton = document.querySelector<HTMLButtonElement>('#send')!
const copyButton = document.querySelector<HTMLButtonElement>('#copy')!
const stopButton = document.querySelector<HTMLButtonElement>('#stop')!
const actions = document.querySelector<HTMLElement>('#actions')!

let settings = {
	isSpeechEnabled: true,
	voice: null as string | null,
	speechRate: 1.05,
	isTickEnabled: true,
	microphone: null as string | null,
}
/** The transcript has been clicked and is being fixed by hand, so nothing else may write to it. */
let isEditing = false
/** The Talk shortcut, so the hint can name the key that also ends a capture. */
let hotkey = ''

const ACTION_LABELS: Record<string, string> = { task: 'Task', memory: 'Memory', ask: 'Ask Claude' }
/** The ones that go anywhere yet. The rest are drawn and disabled: the bar keeps its shape. */
const ACTION_READY = new Set(['ask', 'task', 'memory'])

/**
 * A ring round the button words from this app usually go to (preferred.ts). It is drawn, not pressed:
 * the ending is still whichever button you choose, or the shortcut's own if you choose none.
 */
function suggest({ ending }: { ending: 'copy' | 'ask' | 'task' | 'memory' }) {
	const button = ending === 'copy' ? copyButton : actions.querySelector(`[data-name="${ending}"]`)
	if (button == null) return
	button.classList.add('is-suggested')
	button.setAttribute('title', 'What you usually do with words from this app')
}

function drawActions({ names }: { names: string[] }) {
	actions.textContent = ''
	for (const name of names) {
		const label = ACTION_LABELS[name]
		if (label == null) continue
		const button = document.createElement('button')
		button.type = 'button'
		button.textContent = label
		button.dataset['name'] = name
		if (ACTION_READY.has(name)) {
			button.addEventListener('click', () => end({ how: name as 'ask' | 'task' | 'memory' }))
		} else {
			// Nothing is drawn and disabled today. The branch stays for the next route: a label arrives
			// before the route behind it does, and the bar should not change shape when it lands.
			button.disabled = true
			button.title = 'This one does not go anywhere yet'
		}
		actions.append(button)
	}
}
let capture: { stream: MediaStream; source: MediaStreamAudioSourceNode } | null = null

// Two short ticks ─────────────────────────────────────────

/**
 * Its own context, made on the first tick: the capture's runs at 16 kHz and only while it is capturing,
 * and the closing tick has to outlive it.
 */
let ticker: AudioContext | null = null

const TICK_SECONDS = 0.07

/** Up when the microphone opens, down when it closes, so the two are never mistaken for each other. */
function tick({ isStarting }: { isStarting: boolean }) {
	if (!settings.isTickEnabled) return
	try {
		ticker ??= new AudioContext()
		void ticker.resume()
		const at = ticker.currentTime
		const tone = ticker.createOscillator()
		const level = ticker.createGain()
		tone.type = 'sine'
		tone.frequency.setValueAtTime(isStarting ? 880 : 587.33, at)
		// An envelope, not a switch. A tone that starts at full volume starts with a click, and the click
		// is the loudest part of it.
		level.gain.setValueAtTime(0, at)
		level.gain.linearRampToValueAtTime(0.16, at + 0.012)
		level.gain.exponentialRampToValueAtTime(0.0001, at + TICK_SECONDS)
		tone.connect(level).connect(ticker.destination)
		tone.start(at)
		tone.stop(at + TICK_SECONDS)
	} catch {
		// A PC with no output device is not a reason for the bar to stop working.
	}
}

function send({ event }: { event: WindowEvent }) {
	window.bol.send(event)
}

// Capture ─────────────────────────────────────────────────────────────────────

/**
 * Open the microphone, and tick once it is actually delivering audio. The tick used to sound the moment
 * the bar was asked to listen, before `getUserMedia` had returned -- so it told you to speak while nothing
 * was recording yet, and those first words were never captured by anything. Now the cue and the
 * microphone are the same moment, and the host logs how long that took.
 */
/**
 * The audio context and the worklet, made once and kept, suspended, between captures. Measured on this
 * PC, making them took 0.86-1.28 s on every single press -- longer than opening the microphone itself --
 * and that was a second of every capture that nothing was recording. Only the microphone is opened and
 * closed per capture now: the privacy light still goes off when the bar does, because it follows the
 * stream, not the context.
 */
type Pipeline = { context: AudioContext; node: AudioWorkletNode }
let pipeline: Promise<Pipeline> | null = null

function capturePipeline(): Promise<Pipeline> {
	pipeline ??= (async () => {
		// Chromium resamples to the context's rate, which is the rate the recognizer is told to expect.
		const context = new AudioContext({ sampleRate: 16_000 })
		await context.audioWorklet.addModule('pcm-worklet.js')
		const node = new AudioWorkletNode(context, 'bol-pcm')
		node.port.onmessage = ({ data }: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => onAudio(data)
		// A worklet only runs when it is connected to something; a silent gain keeps it from being heard.
		const silence = context.createGain()
		silence.gain.value = 0
		node.connect(silence).connect(context.destination)
		if (capture == null) await context.suspend()
		return { context, node }
	})().catch((error: unknown) => {
		pipeline = null // try again on the next capture rather than never
		throw error
	})
	return pipeline
}

/** Which capture is starting or running. A stop while one is still starting bumps it, so it never opens. */
let captureId = 0
/** The capture still opening, if any. A stop makes it stale, so a new start is not refused because of it. */
let startingId: number | null = null
let firstAudio: { askedAt: number; steps: string } | null = null

function onAudio(data: { pcm: ArrayBuffer; level: number }) {
	if (capture == null) return // the tail of a capture that has just been stopped
	if (firstAudio != null) {
		const { askedAt, steps } = firstAudio
		firstAudio = null
		tick({ isStarting: true })
		send({ event: { type: 'micOpen', ms: Math.round(performance.now() - askedAt), steps } })
	}
	send({ event: { type: 'pcm', pcm: data.pcm } })
	drawLevel({ level: data.level })
}

/** The chosen microphone's device id, or null for the Windows default -- including when it has gone. */
async function chosenMicrophone(): Promise<string | null> {
	if (settings.microphone == null) return null
	const devices = await navigator.mediaDevices.enumerateDevices()
	const found = devices.find((device) => device.kind === 'audioinput' && device.label === settings.microphone)
	return found?.deviceId ?? null
}

async function startCapture() {
	if (capture != null || (startingId != null && startingId === captureId)) return
	const id = ++captureId
	startingId = id
	const askedAt = performance.now()
	try {
		// The microphone and the pipeline at once: on a press after the first the pipeline is already there.
		const since = () => Math.round(performance.now() - askedAt)
		let microphoneMs = 0
		let pipelineMs = 0
		const [stream, { context, node }] = await Promise.all([
			chosenMicrophone()
				.then((deviceId) =>
					navigator.mediaDevices.getUserMedia({
						audio: {
							...(deviceId == null ? {} : { deviceId: { exact: deviceId } }),
							channelCount: 1,
							echoCancellation: true,
							noiseSuppression: true,
							autoGainControl: true,
						},
					}),
				)
				.then((opened) => ((microphoneMs = since()), opened)),
			capturePipeline().then((made) => ((pipelineMs = since()), made)),
		])
		if (id !== captureId) {
			// Stopped while it was starting: before this, that left the microphone open with no bar.
			stream.getTracks().forEach((track) => track.stop())
			return
		}
		const source = context.createMediaStreamSource(stream)
		source.connect(node)
		capture = { stream, source }
		const device = stream.getAudioTracks()[0]?.label ?? 'unknown'
		firstAudio = { askedAt, steps: `${device}: microphone ${microphoneMs}, pipeline ${pipelineMs}` }
		await context.resume()
		if (firstAudio != null) firstAudio.steps += `, resumed ${since()}`
	} catch (e) {
		send({ event: { type: 'micError', message: `Bol could not use the microphone (${(e as Error).message}).` } })
	} finally {
		if (startingId === id) startingId = null
	}
}

function stopCapture() {
	captureId++
	const started = capture
	capture = null
	firstAudio = null
	started?.stream.getTracks().forEach((track) => track.stop())
	started?.source.disconnect()
	void pipeline?.then(({ context }) => context.suspend()).catch(() => {})
	drawLevel({ level: 0 })
}

/** Paid at page load, while nobody is waiting, so even the first press finds it made. */
void capturePipeline().catch(() => {})

function drawLevel({ level }: { level: number }) {
	const scaled = Math.min(1, level * 4)
	for (const [index, element] of meterBars.entries()) {
		const weight = 1 - Math.abs(index - (meterBars.length - 1) / 2) / meterBars.length
		element.style.height = `${Math.round(5 + scaled * 16 * weight * 1.6)}px`
	}
}

// Speaking ────────────────────────────────────────────────────────────────────

function pickVoice(): SpeechSynthesisVoice | null {
	const voices = speechSynthesis.getVoices()
	if (voices.length === 0) return null
	if (settings.voice != null) {
		const chosen = voices.find((voice) => voice.name === settings.voice)
		if (chosen != null) return chosen
	}
	return voices.find((voice) => voice.lang.startsWith('en') && voice.localService) ?? voices[0] ?? null
}

// Playing what vox sends ──────────────────────────────────────────────────────
//
// The host turns a reply into 24 kHz mono signed 16-bit PCM, a sentence at a time, and sends the bytes
// here because this is the only place with an audio context to play them in. Pieces are scheduled one
// after another on the context's own clock rather than played when they arrive: a `start()` timed off
// wall-clock arrival leaves an audible seam at every sentence boundary, and the first piece is often
// still playing when the second is made.

/** Its own context, like the ticks have: this one runs at vox's rate so nothing is resampled. */
let player: AudioContext | null = null
/** The instant, on the context's clock, that the next piece should begin. */
let playAt = 0
/** Pieces scheduled and not yet finished. */
let playing = 0
/** Whether more pieces may still arrive for this reply. */
let isReplyOpen = false
/**
 * Rises whenever a reply starts or the bar closes. A piece that finishes after that belongs to a reply
 * nobody is listening to, and must not be the one that reports the speaking as done.
 */
let replyToken = 0

/** A new vox reply: forget anything still scheduled from the last one. */
function beginVoxReply() {
	stopVoxReply()
	isReplyOpen = true
}

function playPiece({ pcm, sampleRate }: { pcm: ArrayBuffer; sampleRate: number }) {
	const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2))
	if (samples.length === 0) return
	try {
		player ??= new AudioContext({ sampleRate })
		void player.resume()
		const context = player
		const buffer = context.createBuffer(1, samples.length, sampleRate)
		const channel = buffer.getChannelData(0)
		// 32768 rather than 32767: the negative rail is -32768, and dividing by the positive one
		// would push the loudest troughs just past -1.
		for (let i = 0; i < samples.length; i += 1) channel[i] = (samples[i] ?? 0) / 32768
		const source = context.createBufferSource()
		source.buffer = buffer
		source.connect(context.destination)
		// Never behind the clock: a start time already in the past plays immediately and overlaps
		// whatever is still sounding.
		playAt = Math.max(playAt, context.currentTime)
		const mine = replyToken
		playing += 1
		source.onended = () => {
			if (mine !== replyToken) return
			playing -= 1
			finishWhenDrained()
		}
		source.start(playAt)
		playAt += buffer.duration
	} catch {
		// No context, no audio: end the turn rather than leave the bar on `speaking` for ever.
		isReplyOpen = false
		playing = 0
		send({ event: { type: 'speechDone' } })
	}
}

/** The host has no more pieces; once what is queued has played, the reply has been read. */
function endVoxReply() {
	isReplyOpen = false
	finishWhenDrained()
}

function finishWhenDrained() {
	if (isReplyOpen || playing > 0) return
	send({ event: { type: 'speechDone' } })
}

/** Drop everything scheduled, without closing the context: the next reply reuses it. */
function stopVoxReply() {
	replyToken += 1
	isReplyOpen = false
	playing = 0
	playAt = 0
	if (player != null) {
		// Closing and remaking the context per reply costs tens of milliseconds and a device change;
		// suspending it is enough to silence what is scheduled.
		void player.suspend().then(() => player?.resume())
	}
}

function speak({ text }: { text: string }) {
	speechSynthesis.cancel()
	const spoken = speakable({ text })
	if (spoken === '') return send({ event: { type: 'speechDone' } })
	const utterance = new SpeechSynthesisUtterance(spoken)
	const voice = pickVoice()
	if (voice != null) utterance.voice = voice
	utterance.rate = settings.speechRate
	utterance.onend = () => send({ event: { type: 'speechDone' } })
	utterance.onerror = () => send({ event: { type: 'speechDone' } })
	speechSynthesis.speak(utterance)
}

// The bar ─────────────────────────────────────────────────────────────────────

function setState({ state }: { state: string }) {
	body.className = `is-open state-${state}`
	statusLabel.textContent = STATUS[state] ?? ''
	hint.textContent = state === 'listening' && hotkey !== '' ? `${hotkey} to dictate` : ''
}

function reset() {
	heard.textContent = ''
	heard.classList.remove('is-interim')
	reply.textContent = ''
	reply.classList.remove('is-error')
	activity.textContent = ''
	stopEditing()
	// Last capture's suggestion, which was about the app you were in then.
	for (const marked of document.querySelectorAll('.is-suggested')) {
		marked.classList.remove('is-suggested')
		marked.removeAttribute('title')
	}
}

window.bol.onEvent((event) => {
	switch (event.type) {
		case 'config':
			settings = {
				isSpeechEnabled: event.isSpeechEnabled,
				voice: event.voice,
				speechRate: event.speechRate,
				isTickEnabled: event.isTickEnabled,
				microphone: event.microphone,
			}
			hotkey = event.hotkey
			drawActions({ names: event.actionButtons })
			break
		case 'key':
			// Shift+Enter is a different accelerator and is never taken, so anything arriving here is bare.
			onKey({ key: event.key, hasShift: false })
			break
		case 'listen':
			reset()
			setState({ state: 'listening' })
			// ↻ keeps the microphone running, so startCapture will not tick for it: the bar does it here.
			if (capture != null) tick({ isStarting: true })
			void startCapture()
			break
		case 'transcript':
			// Being fixed by hand: the words on the bar are the user's now, not the recognizer's.
			if (isEditing) break
			heard.textContent = event.text
			heard.classList.toggle('is-interim', !event.isFinal)
			// Follow the words being said, not the ones said a minute ago.
			heard.scrollTop = heard.scrollHeight
			break
		case 'captureOnly':
			// Dictation: the microphone runs, but the bar stays out of sight. All the more reason for a
			// tick -- there is nothing on screen to look at at all. startCapture sounds it once audio flows.
			void startCapture()
			break
		case 'stopCapture':
			tick({ isStarting: false })
			stopCapture()
			break
		case 'suggest':
			suggest({ ending: event.ending })
			break
		case 'state':
			setState({ state: event.state })
			break
		case 'activity':
			activity.textContent = event.text
			break
		case 'reply':
			reply.textContent = [reply.textContent, event.text].filter((part) => part !== '').join('\n')
			reply.scrollTop = reply.scrollHeight
			break
		case 'result':
			activity.textContent = ''
			reply.textContent = event.text
			reply.classList.toggle('is-error', event.isError)
			// Who speaks is the host's decision (see HostEvent.result): it is the side that knows the
			// setting, whether vox is loaded, and whether the words are in a language it can manage.
			if (event.speak === 'vox') beginVoxReply()
			else if (event.speak === 'windows') speak({ text: event.text })
			break
		case 'error':
			activity.textContent = ''
			reply.textContent = event.message
			reply.classList.add('is-error')
			break
		case 'speech':
			playPiece({ pcm: event.pcm, sampleRate: event.sampleRate })
			break
		case 'speechEnd':
			endVoxReply()
			break
		case 'hide':
			stopCapture()
			speechSynthesis.cancel()
			stopVoxReply()
			body.classList.remove('is-open')
			reset()
			break
		default:
			break
	}
})

/**
 * Fixing a word before it goes anywhere. Clicking into the transcript is a deliberate act -- you have
 * already left the box you were dictating into -- so this is the one place the bar asks for the keyboard,
 * and it asks only once the microphone is off: whatever is said next cannot overwrite what is being typed.
 *
 * The capture is over by the time any of this happens, which is what makes it safe. The rule it appears to
 * break (the bar never takes focus) is about the paste racing a focus change, and there is no paste
 * pending here; when one does go out, pasteTarget's fallback hands the keyboard back to the window from
 * trigger time, which is the case it was written for.
 */
function startEditing() {
	if (isEditing || !document.body.classList.contains('state-listening')) return
	isEditing = true
	stopCapture()
	heard.setAttribute('contenteditable', 'plaintext-only')
	heard.classList.add('is-editing')
	send({ event: { type: 'edit', isOn: true } })
}

/** Done fixing, nothing sent: the words stay as edited and the keyboard goes back. */
function stopEditing() {
	if (!isEditing) return
	isEditing = false
	heard.removeAttribute('contenteditable')
	heard.classList.remove('is-editing')
	send({ event: { type: 'edit', isOn: false } })
}

/** Ending the capture, with the words as they stand -- the edited ones when they were edited. */
function end({ how }: { how: 'dictate' | 'copy' | 'ask' | 'task' | 'memory' }) {
	const edited = isEditing ? (heard.textContent ?? '') : null
	stopEditing()
	send({ event: { type: 'end', how, ...(edited == null ? {} : { text: edited }) } })
}

// The tick is the same ending as Enter and as a second Talk press: one meaning, three ways to say it.
sendButton.addEventListener('click', () => end({ how: 'dictate' }))
// Starting again is the host's to do: it owns the recognizer, whose socket is carrying everything said
// so far. Clearing only the words on screen would leave them arriving again as the next final.
againButton.addEventListener('click', () => {
	stopEditing()
	send({ event: { type: 'restart' } })
})
copyButton.addEventListener('click', () => end({ how: 'copy' }))
stopButton.addEventListener('click', () => send({ event: { type: 'cancel' } }))
heard.addEventListener('click', startEditing)
// The focus arrives from the host a moment after it is asked for, and the caret with it.
window.addEventListener('focus', () => {
	if (isEditing) heard.focus()
})

/**
 * The window is sized to the bar, not the other way round, so the page has to say how tall it has
 * drawn itself. Any window bigger than what is painted in it is transparent nothing sitting over the
 * app being dictated into, quietly taking the clicks meant for its text box.
 */
const PAGE_PADDING = 24
let toldHeight = 0
function reportSize() {
	const height = Math.ceil(bar.getBoundingClientRect().height) + PAGE_PADDING * 2
	if (height === toldHeight) return
	toldHeight = height
	send({ event: { type: 'size', height } })
}
new ResizeObserver(() => reportSize()).observe(bar)

/**
 * Enter ends the capture exactly as the Talk shortcut does, and Escape puts the bar away. The bar has no
 * keyboard of its own, so these almost always arrive from the host as a `key` event: main.ts takes the
 * two keys from every other app for as long as the bar is on screen. Both ways in end up here, so there
 * is one answer to each key rather than two that can drift apart.
 */
function onKey({ key, hasShift }: { key: string; hasShift: boolean }) {
	if (key === 'Enter' && !hasShift) end({ how: 'dictate' })
	else if (key === 'Escape') {
		// Mid-edit, Escape means "stop fixing it", not "throw it away": the words were still spoken once.
		if (isEditing) stopEditing()
		else send({ event: { type: 'cancel' } })
	}
}

// Still wired, for the one case the bar can be focused -- a transcript being fixed by hand. The host
// holds both keys then too, so in practice this fires only for a key it did not take.
window.addEventListener('keydown', (keyEvent) => {
	if (keyEvent.key !== 'Enter' && keyEvent.key !== 'Escape') return
	if (keyEvent.key === 'Enter' && keyEvent.shiftKey) return
	keyEvent.preventDefault()
	onKey({ key: keyEvent.key, hasShift: keyEvent.shiftKey })
})

// No drag region: one would eat the mousemove the window needs to know the pointer is over the bar, and a
// bar that is always in the same place has nowhere to be dragged to.

speechSynthesis.addEventListener('voiceschanged', () => void pickVoice())
send({ event: { type: 'ready' } })
