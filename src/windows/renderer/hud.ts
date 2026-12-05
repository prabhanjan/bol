/// <reference lib="dom" />
// The bar: the microphone, the words on screen, and the voice that reads the answer back.
//
// It lives in the window because that is where Chromium puts getUserMedia and the system (SAPI) voices.
// Captured audio goes to the host as 16 kHz mono signed 16-bit PCM, which is what the recognizer wants.

import type { HostEvent, WindowEvent } from '../main/ipc'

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

let settings = { isSpeechEnabled: true, voice: null as string | null, speechRate: 1.05, isTickEnabled: true }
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
let capture: { context: AudioContext; stream: MediaStream } | null = null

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

async function startCapture() {
	if (capture != null) return
	try {
		const stream = await navigator.mediaDevices.getUserMedia({
			audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
		})
		// Chromium resamples to the context's rate, which is the rate the recognizer is told to expect.
		const context = new AudioContext({ sampleRate: 16_000 })
		await context.audioWorklet.addModule('pcm-worklet.js')
		const node = new AudioWorkletNode(context, 'bol-pcm')
		node.port.onmessage = ({ data }: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => {
			send({ event: { type: 'pcm', pcm: data.pcm } })
			drawLevel({ level: data.level })
		}
		context.createMediaStreamSource(stream).connect(node)
		// A worklet only runs when it is connected to something; a silent gain keeps it from being heard.
		const silence = context.createGain()
		silence.gain.value = 0
		node.connect(silence).connect(context.destination)
		capture = { context, stream }
	} catch (e) {
		send({ event: { type: 'micError', message: `Bol could not use the microphone (${(e as Error).message}).` } })
	}
}

function stopCapture() {
	const started = capture
	capture = null
	started?.stream.getTracks().forEach((track) => track.stop())
	void started?.context.close()
	drawLevel({ level: 0 })
}

function drawLevel({ level }: { level: number }) {
	const scaled = Math.min(1, level * 4)
	for (const [index, element] of meterBars.entries()) {
		const weight = 1 - Math.abs(index - (meterBars.length - 1) / 2) / meterBars.length
		element.style.height = `${Math.round(5 + scaled * 16 * weight * 1.6)}px`
	}
}

// Speaking ────────────────────────────────────────────────────────────────────

/** Markdown the model slipped in anyway, taken back out before the voice reads it. */
function speakable({ text }: { text: string }): string {
	return text
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/`([^`]*)`/g, '$1')
		.replace(/\*\*([^*]*)\*\*/g, '$1')
		.replace(/\*([^*]*)\*/g, '$1')
		.replace(/^#{1,6}\s*/gm, '')
		.replace(/^[-*]\s+/gm, '')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.trim()
}

function pickVoice(): SpeechSynthesisVoice | null {
	const voices = speechSynthesis.getVoices()
	if (voices.length === 0) return null
	if (settings.voice != null) {
		const chosen = voices.find((voice) => voice.name === settings.voice)
		if (chosen != null) return chosen
	}
	return voices.find((voice) => voice.lang.startsWith('en') && voice.localService) ?? voices[0] ?? null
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
			tick({ isStarting: true })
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
			// tick -- there is nothing on screen to look at at all.
			tick({ isStarting: true })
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
			if (settings.isSpeechEnabled) speak({ text: event.text })
			break
		case 'error':
			activity.textContent = ''
			reply.textContent = event.message
			reply.classList.add('is-error')
			break
		case 'hide':
			stopCapture()
			speechSynthesis.cancel()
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
