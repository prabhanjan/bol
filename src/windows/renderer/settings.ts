/// <reference lib="dom" />
// The settings window. Every control saves as you change it — there is no Save button to forget.

import type { Config } from '../main/config'
import type { SettingsEvent, SettingsInput } from '../main/ipc'

declare global {
	interface Window {
		bolSettings: {
			onEvent: (handler: (event: SettingsEvent) => void) => void
			send: (input: SettingsInput) => void
		}
	}
}

const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!

const hotkey = $<HTMLInputElement>('hotkey')
const hotkeyNote = $<HTMLElement>('hotkey-note')
const effort = $<HTMLSelectElement>('effort')
const screenToggle = $<HTMLInputElement>('screen')
const workspacePath = $<HTMLElement>('workspace-path')
const dictation = $<HTMLInputElement>('dictation')
const dictationKey = $<HTMLSelectElement>('dictation-key')
const dictationHold = $<HTMLInputElement>('dictation-hold')
const dictationDelivery = $<HTMLSelectElement>('dictation-delivery')
const speech = $<HTMLInputElement>('speech')
const voice = $<HTMLSelectElement>('voice')
const rate = $<HTMLInputElement>('rate')
const plan = $<HTMLElement>('plan')
const claudeNote = $<HTMLElement>('claude-note')
const saved = $<HTMLElement>('saved')

let current: Config | null = null
/** True while the host's values are being written into the controls, so that does not look like an edit. */
let isLoading = false

function send({ input }: { input: SettingsInput }) {
	window.bolSettings.send(input)
}

function save({ change }: { change: Partial<Config> }) {
	if (isLoading) return
	send({ input: { type: 'save', config: change } })
	saved.classList.add('is-shown')
	setTimeout(() => saved.classList.remove('is-shown'), 1200)
}

// Voices come from the system, so the list is built here rather than passed in.
function fillVoices() {
	const voices = speechSynthesis.getVoices()
	const chosen = current?.voice ?? ''
	voice.textContent = ''
	const auto = document.createElement('option')
	auto.value = ''
	auto.textContent = 'System default'
	voice.append(auto)
	for (const available of voices) {
		const option = document.createElement('option')
		option.value = available.name
		option.textContent = `${available.name}${available.lang === '' ? '' : ` · ${available.lang}`}`
		voice.append(option)
	}
	voice.value = voices.some((available) => available.name === chosen) ? chosen : ''
}

window.bolSettings.onEvent((event) => {
	switch (event.type) {
		case 'config': {
			isLoading = true
			current = event.config
			hotkey.value = event.config.hotkey
			hotkeyNote.textContent = event.isHotkeyRegistered
				? 'Press this anywhere to open the voice bar.'
				: 'Another app has claimed this shortcut. Try a different one.'
			effort.value = event.config.effort
			screenToggle.checked = event.config.isScreenEnabled
			workspacePath.textContent = event.config.workspaceDir ?? "Bol's own folder"
			dictation.checked = event.config.isDictationEnabled
			dictationKey.textContent = ''
			for (const key of event.dictationKeys) {
				const option = document.createElement('option')
				option.value = key.id
				option.textContent = key.title
				dictationKey.append(option)
			}
			dictationKey.value = event.config.dictationKey
			dictationHold.value = String(event.config.dictationMinimumHoldMs)
			dictationDelivery.value = event.config.dictationDelivery
			speech.checked = event.config.isSpeechEnabled
			rate.value = String(event.config.speechRate)
			fillVoices()
			claudeNote.textContent =
				event.claude.path == null
					? 'Claude Code was not found on your PATH. Bol needs it.'
					: `Signed in as ${event.claude.plan ?? 'your Claude account'}. Dictation does not use the plan; talking to Bol does.`
			isLoading = false
			break
		}
		case 'plan': {
			plan.textContent = ''
			if (event.limits == null || event.limits.length === 0) {
				const note = document.createElement('div')
				note.className = 'note'
				note.textContent = event.error ?? 'No limits are close enough to report.'
				plan.append(note)
				break
			}
			for (const limit of event.limits) {
				const row = document.createElement('div')
				row.className = 'meter'
				const name = document.createElement('div')
				name.className = 'name'
				name.textContent = limit.title
				const track = document.createElement('div')
				track.className = 'track'
				const fill = document.createElement('div')
				fill.className = `fill ${limit.severity === 'normal' ? '' : limit.severity}`.trim()
				fill.style.width = `${Math.min(100, Math.max(2, limit.percent))}%`
				track.append(fill)
				const value = document.createElement('div')
				value.className = 'value'
				value.textContent = `${limit.percent}% · ${limit.resetsIn}`
				row.append(name, track, value)
				plan.append(row)
			}
			break
		}
		default:
			break
	}
})

hotkey.addEventListener('change', () => save({ change: { hotkey: hotkey.value.trim() } }))
effort.addEventListener('change', () => save({ change: { effort: effort.value as Config['effort'] } }))
screenToggle.addEventListener('change', () => save({ change: { isScreenEnabled: screenToggle.checked } }))
dictation.addEventListener('change', () => save({ change: { isDictationEnabled: dictation.checked } }))
dictationKey.addEventListener('change', () => save({ change: { dictationKey: dictationKey.value } }))
dictationHold.addEventListener('change', () =>
	save({ change: { dictationMinimumHoldMs: Number(dictationHold.value) } }),
)
dictationDelivery.addEventListener('change', () =>
	save({ change: { dictationDelivery: dictationDelivery.value as Config['dictationDelivery'] } }),
)
speech.addEventListener('change', () => save({ change: { isSpeechEnabled: speech.checked } }))
voice.addEventListener('change', () => save({ change: { voice: voice.value === '' ? null : voice.value } }))
rate.addEventListener('change', () => save({ change: { speechRate: Number(rate.value) } }))

$<HTMLButtonElement>('test-voice').addEventListener('click', () => {
	speechSynthesis.cancel()
	const utterance = new SpeechSynthesisUtterance('Ready when you are.')
	const chosen = speechSynthesis.getVoices().find((available) => available.name === voice.value)
	if (chosen != null) utterance.voice = chosen
	utterance.rate = Number(rate.value)
	speechSynthesis.speak(utterance)
})
$<HTMLButtonElement>('pick-workspace').addEventListener('click', () => send({ input: { type: 'pickWorkspace' } }))
$<HTMLButtonElement>('refresh-plan').addEventListener('click', () => send({ input: { type: 'plan' } }))
$<HTMLButtonElement>('open-folder').addEventListener('click', () => send({ input: { type: 'open', what: 'folder' } }))
$<HTMLButtonElement>('open-log').addEventListener('click', () => send({ input: { type: 'open', what: 'log' } }))
$<HTMLButtonElement>('open-mcp').addEventListener('click', () => send({ input: { type: 'open', what: 'mcp' } }))
$<HTMLButtonElement>('new-conversation').addEventListener('click', () =>
	send({ input: { type: 'brain', action: 'reset' } }),
)
$<HTMLButtonElement>('restart-brain').addEventListener('click', () =>
	send({ input: { type: 'brain', action: 'restart' } }),
)
$<HTMLButtonElement>('talk').addEventListener('click', () => send({ input: { type: 'talk' } }))

speechSynthesis.addEventListener('voiceschanged', fillVoices)
send({ input: { type: 'ready' } })
send({ input: { type: 'plan' } })
