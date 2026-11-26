/// <reference lib="dom" />
// The dictation pill: a read-out of what Bol is hearing. It captures nothing and types nothing — the
// microphone stays with the main bar's window, and the words are delivered by the host.

import type { PillEvent } from '../main/ipc'

declare global {
	interface Window {
		bolPill: { onEvent: (handler: (event: PillEvent) => void) => void }
	}
}

const body = document.body
const text = document.querySelector<HTMLElement>('#text')!
const line = document.querySelector<HTMLElement>('#text span')!
const meterBars = [...document.querySelectorAll<HTMLElement>('#meter i')]

function draw({ level }: { level: number }) {
	const scaled = Math.min(1, level * 4)
	for (const [index, element] of meterBars.entries()) {
		const weight = 1 - Math.abs(index - (meterBars.length - 1) / 2) / meterBars.length
		element.style.height = `${Math.round(4 + scaled * 13 * weight * 1.6)}px`
	}
}

window.bolPill.onEvent((event) => {
	switch (event.type) {
		case 'phase': {
			body.className = `is-open phase-${event.phase}`
			const shown = event.message ?? event.text
			const isHint = shown === ''
			line.textContent = isHint ? (event.phase === 'working' ? 'Typing…' : 'Listening…') : shown
			text.classList.toggle('is-hint', isHint)
			if (event.phase !== 'listening') draw({ level: 0 })
			break
		}
		case 'level':
			draw({ level: event.level })
			break
		case 'hide':
			body.classList.remove('is-open')
			break
		default:
			break
	}
})
