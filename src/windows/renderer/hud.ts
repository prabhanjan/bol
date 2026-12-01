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
	choosing: 'Where to?',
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
const sendButton = document.querySelector<HTMLButtonElement>('#send')!
const stopButton = document.querySelector<HTMLButtonElement>('#stop')!
const routeButtons = [...document.querySelectorAll<HTMLButtonElement>('#routes button')]

let settings = { isSpeechEnabled: true, voice: null as string | null, speechRate: 1.05 }
/** The Talk shortcut, so the hint can name the key that also ends a capture. */
let hotkey = ''
/** Whether this capture ends by being told where it goes, which is what puts the routes on screen. */
let hasRoutes = false
let capture: { context: AudioContext; stream: MediaStream } | null = null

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
	body.className = `is-open state-${state}${hasRoutes ? ' has-routes' : ''}`
	statusLabel.textContent = STATUS[state] ?? ''
	// While it is being chosen, the one thing worth saying is that nothing is riding on the answer.
	hint.textContent =
		state === 'choosing'
			? 'Already on the clipboard'
			: state === 'listening' && hotkey !== ''
				? `${hotkey} to send`
				: ''
}

function reset() {
	heard.textContent = ''
	heard.classList.remove('is-interim')
	reply.textContent = ''
	reply.classList.remove('is-error')
	activity.textContent = ''
}

window.bol.onEvent((event) => {
	switch (event.type) {
		case 'config':
			settings = { isSpeechEnabled: event.isSpeechEnabled, voice: event.voice, speechRate: event.speechRate }
			hotkey = event.hotkey
			break
		case 'routes':
			hasRoutes = event.isOn
			body.classList.toggle('has-routes', event.isOn)
			break
		case 'listen':
			reset()
			setState({ state: 'listening' })
			void startCapture()
			break
		case 'transcript':
			heard.textContent = event.text
			heard.classList.toggle('is-interim', !event.isFinal)
			// Follow the words being said, not the ones said a minute ago.
			heard.scrollTop = heard.scrollHeight
			break
		case 'captureOnly':
			// Dictation: the microphone runs, but the bar stays out of sight.
			void startCapture()
			break
		case 'stopCapture':
			stopCapture()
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
			isPointerOverBar = false
			hasRoutes = false
			stopCapture()
			speechSynthesis.cancel()
			body.classList.remove('is-open')
			reset()
			break
		default:
			break
	}
})

// The bar has no keyboard of its own, so these two are how a capture is sent or stopped with the pointer.
sendButton.addEventListener('click', () => send({ event: { type: 'submit' } }))
// Clicked while still listening it also ends the capture; clicked after, it answers the question.
for (const button of routeButtons) {
	const route = button.dataset['route']
	if (route !== 'dictate' && route !== 'ask') continue
	button.addEventListener('click', () => send({ event: { type: 'route', route } }))
}
stopButton.addEventListener('click', () => send({ event: { type: 'cancel' } }))

/**
 * The window lets the pointer straight through to the app underneath, so a click meant for a text box
 * behind the bar still reaches it. That has to be lifted while the pointer is over the bar, or its own
 * buttons would be unclickable; Electron keeps forwarding mousemove while clicks are ignored, which is
 * what makes knowing the difference possible at all.
 */
let isPointerOverBar = false
function tellPointer({ isOver }: { isOver: boolean }) {
	if (isOver === isPointerOverBar) return
	isPointerOverBar = isOver
	send({ event: { type: 'pointer', isOver } })
}
window.addEventListener('mousemove', (mouseEvent) => {
	const under = document.elementFromPoint(mouseEvent.clientX, mouseEvent.clientY)
	tellPointer({ isOver: under != null && bar.contains(under) })
})

// Still wired, for the one case the bar can be focused: nothing else reaches it, and nothing is lost if
// it never fires.
window.addEventListener('keydown', (keyEvent) => {
	if (keyEvent.key === 'Enter' && !keyEvent.shiftKey) {
		keyEvent.preventDefault()
		send({ event: { type: 'submit' } })
	} else if (keyEvent.key === 'Escape') {
		keyEvent.preventDefault()
		send({ event: { type: 'cancel' } })
	}
})

// No drag region: one would eat the mousemove the window needs to know the pointer is over the bar, and a
// bar that is always in the same place has nowhere to be dragged to.

speechSynthesis.addEventListener('voiceschanged', () => void pickVoice())
send({ event: { type: 'ready' } })
