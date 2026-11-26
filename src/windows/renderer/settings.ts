/// <reference lib="dom" />
// The settings window: a sidebar of panes over the same cards and rows the Mac app uses
// (src/swift/settings/). Every control saves as you change it — there is no Save button to forget.

import type { Config } from '../main/config'
import type { DictationRecord, MemoryItem, SettingsEvent, SettingsInput } from '../main/ipc'

declare global {
	interface Window {
		bolSettings: {
			onEvent: (handler: (event: SettingsEvent) => void) => void
			send: (input: SettingsInput) => void
		}
	}
}

const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!

/** How often the "Updated 2m ago" line is rewritten, and how often usage is fetched again. */
const CLOCK_MS = 30_000
const USAGE_REFRESH_MS = 60_000

let current: Config | null = null
/** True while the host's values are being written into the controls, so that does not look like an edit. */
let isLoading = false

function send({ input }: { input: SettingsInput }) {
	window.bolSettings.send(input)
}

function save({ change }: { change: Partial<Config> }) {
	if (isLoading) return
	send({ input: { type: 'save', config: change } })
	$('saved').classList.add('is-shown')
	setTimeout(() => $('saved').classList.remove('is-shown'), 1_400)
}

/** An `<svg><use/></svg>` pair, built as nodes: the lists are drawn from values, never from markup. */
function icon({ name }: { name: string }): SVGSVGElement {
	const ns = 'http://www.w3.org/2000/svg'
	const svg = document.createElementNS(ns, 'svg')
	const use = document.createElementNS(ns, 'use')
	use.setAttribute('href', `#i-${name}`)
	svg.append(use)
	return svg
}

function element<K extends keyof HTMLElementTagNameMap>({
	tag,
	className,
	text,
}: {
	tag: K
	className?: string
	text?: string
}): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag)
	if (className != null) node.className = className
	if (text != null) node.textContent = text
	return node
}

/** Paths read better as ~\.bol\log than with your whole home folder in front of them. */
let home = ''
function shortPath({ path }: { path: string }): string {
	return home !== '' && path.startsWith(home) ? `~${path.slice(home.length)}` : path
}

function emptyNote({ text }: { text: string }): HTMLElement {
	return element({ tag: 'div', className: 'empty', text })
}

// Panes ───────────────────────────────────────────────────────────────────────

function showPane({ name }: { name: string }) {
	for (const button of document.querySelectorAll<HTMLButtonElement>('nav button')) {
		const isCurrent = button.dataset['pane'] === name
		button.setAttribute('aria-current', String(isCurrent))
		if (isCurrent) $('pane-title').textContent = button.textContent?.trim() ?? ''
	}
	for (const pane of document.querySelectorAll<HTMLElement>('.pane')) {
		pane.classList.toggle('is-shown', pane.dataset['pane'] === name)
	}
	$('scroll').scrollTop = 0
	if (name === 'dictation') send({ input: { type: 'dictations' } })
	if (name === 'memory') send({ input: { type: 'memories' } })
}

for (const button of document.querySelectorAll<HTMLButtonElement>('nav button')) {
	button.addEventListener('click', () => showPane({ name: button.dataset['pane'] ?? 'assistant' }))
}

// Plan usage ──────────────────────────────────────────────────────────────────

let usageUpdatedAt: number | null = null

function drawUpdated() {
	if (usageUpdatedAt == null) return
	const seconds = Math.round((Date.now() - usageUpdatedAt) / 1_000)
	$('plan-updated').textContent = seconds < 45 ? 'Updated just now' : `Updated ${Math.round(seconds / 60)}m ago`
}

function drawPlan({ event }: { event: Extract<SettingsEvent, { type: 'plan' }> }) {
	const plan = $('plan')
	if (event.isLoading === true) {
		// A refresh behind the scenes leaves the numbers up; only an empty card says it is loading.
		if (plan.childElementCount > 0) return
		plan.append(emptyNote({ text: 'Loading usage…' }))
		return
	}
	plan.textContent = ''
	usageUpdatedAt = Date.now()
	drawUpdated()
	if (event.limits == null || event.limits.length === 0) {
		plan.append(emptyNote({ text: event.error ?? 'No limits are close enough to report.' }))
		return
	}
	for (const limit of event.limits) {
		const meter = element({ tag: 'div', className: 'meter' })
		const top = element({ tag: 'div', className: 'top' })
		top.append(element({ tag: 'span', text: limit.title }))
		if (limit.isActive === true) top.append(element({ tag: 'span', className: 'badge', text: 'Active' }))
		top.append(element({ tag: 'span', className: 'used', text: `${Math.round(limit.percent)}% used` }))
		const track = element({ tag: 'div', className: 'track' })
		const fill = element({ tag: 'div', className: `fill ${limit.severity === 'normal' ? '' : limit.severity}` })
		// A sliver for anything above zero, so a started window is visible.
		fill.style.width = `${limit.percent <= 0 ? 0 : Math.max(1.5, Math.min(100, limit.percent))}%`
		track.append(fill)
		meter.append(top, track, element({ tag: 'div', className: 'resets', text: limit.resetsIn }))
		plan.append(meter)
	}
}

// Dictation history ───────────────────────────────────────────────────────────

function when({ at }: { at: string }): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	const minutes = Math.round((Date.now() - date.getTime()) / 60_000)
	if (minutes < 1) return 'just now'
	if (minutes < 60) return `${minutes}m ago`
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`
	return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function drawDictations({ records }: { records: DictationRecord[] }) {
	const list = $('dictations')
	list.textContent = ''
	if (records.length === 0) {
		list.append(emptyNote({ text: 'Nothing dictated yet' }))
		return
	}
	for (const record of records.slice(0, 12)) {
		const item = element({ tag: 'div', className: 'item' })
		const body = element({ tag: 'div', className: 'body' })
		body.append(element({ tag: 'b', text: record.text }), element({ tag: 'span', text: when({ at: record.at }) }))
		const copy = element({ tag: 'button', className: 'icon' })
		copy.title = 'Copy'
		copy.append(icon({ name: 'copy' }))
		copy.addEventListener('click', () => {
			send({ input: { type: 'copy', text: record.text } })
			copy.textContent = ''
			copy.append(icon({ name: 'check' }))
			setTimeout(() => {
				copy.textContent = ''
				copy.append(icon({ name: 'copy' }))
			}, 1_200)
		})
		item.append(body, copy)
		list.append(item)
	}
}

// Memories ────────────────────────────────────────────────────────────────────

let memories: MemoryItem[] = []
/** The memory whose Forget button is armed: a second click deletes it. */
let armed: string | null = null

function drawMemories() {
	const query = $<HTMLInputElement>('memory-search').value.trim().toLowerCase()
	const shown = memories.filter(
		(memory) => query === '' || `${memory.name} ${memory.description}`.toLowerCase().includes(query),
	)
	$('memory-count').textContent = `${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}`
	const list = $('memories')
	list.textContent = ''
	if (shown.length === 0) {
		list.append(emptyNote({ text: memories.length === 0 ? 'Nothing remembered yet' : 'No memory matches that' }))
		return
	}
	for (const memory of shown) {
		const item = element({ tag: 'div', className: 'item' })
		const body = element({ tag: 'div', className: 'body' })
		body.append(
			element({ tag: 'b', text: memory.name }),
			element({ tag: 'span', text: memory.description === '' ? memory.file : memory.description }),
		)
		const forget = element({ tag: 'button', className: 'btn', text: armed === memory.file ? 'Sure?' : 'Forget' })
		forget.addEventListener('click', () => {
			if (armed === memory.file) {
				armed = null
				send({ input: { type: 'forgetMemory', file: memory.file } })
				return
			}
			armed = memory.file
			drawMemories()
			setTimeout(() => {
				if (armed !== memory.file) return
				armed = null
				drawMemories()
			}, 3_000)
		})
		item.append(body, forget)
		list.append(item)
	}
}

// Voices ──────────────────────────────────────────────────────────────────────

// Voices come from the system, so the list is built here rather than passed in.
function fillVoices() {
	const voice = $<HTMLSelectElement>('voice')
	const voices = speechSynthesis.getVoices()
	const chosen = current?.voice ?? ''
	voice.textContent = ''
	const auto = element({ tag: 'option', text: 'System default' })
	auto.value = ''
	voice.append(auto)
	for (const available of voices) {
		const option = element({
			tag: 'option',
			text: `${available.name}${available.lang === '' ? '' : ` · ${available.lang}`}`,
		})
		option.value = available.name
		voice.append(option)
	}
	voice.value = voices.some((available) => available.name === chosen) ? chosen : ''
}

// Host events ─────────────────────────────────────────────────────────────────

function drawKeycaps({ hotkey }: { hotkey: string }) {
	const keys = $('talk-keys')
	keys.textContent = ''
	for (const part of hotkey.split('+')) {
		keys.append(element({ tag: 'kbd', text: part.replace('Control', 'Ctrl').replace('Super', 'Win') }))
	}
}

window.bolSettings.onEvent((event) => {
	switch (event.type) {
		case 'config': {
			isLoading = true
			current = event.config
			$<HTMLInputElement>('hotkey').value = event.config.hotkey
			$('hotkey-note').textContent = event.isHotkeyRegistered
				? 'Press this anywhere to open the voice bar'
				: 'Another app has claimed this shortcut. Try a different one.'
			drawKeycaps({ hotkey: event.config.hotkey })
			$<HTMLSelectElement>('model').value = event.config.model
			$<HTMLSelectElement>('effort').value = event.config.effort
			$<HTMLInputElement>('screen').checked = event.config.isScreenEnabled
			$<HTMLInputElement>('chrome').checked = event.config.isChromeEnabled
			$<HTMLInputElement>('login').checked = event.isLaunchAtLogin
			home = event.home
			$('workspace-path').textContent = shortPath({ path: event.config.workspaceDir ?? event.workspaceDefault })
			$<HTMLInputElement>('dictation').checked = event.config.isDictationEnabled
			const key = $<HTMLSelectElement>('dictation-key')
			key.textContent = ''
			for (const available of event.dictationKeys) {
				const option = element({ tag: 'option', text: available.title })
				option.value = available.id
				key.append(option)
			}
			key.value = event.config.dictationKey
			$<HTMLInputElement>('dictation-hold').value = String(event.config.dictationMinimumHoldMs)
			$('dictation-hold-value').textContent = `${event.config.dictationMinimumHoldMs}ms`
			$<HTMLSelectElement>('dictation-delivery').value = event.config.dictationDelivery
			$<HTMLInputElement>('speech').checked = event.config.isSpeechEnabled
			$<HTMLInputElement>('rate').value = String(event.config.speechRate)
			$('rate-value').textContent = `${event.config.speechRate.toFixed(2)}×`
			fillVoices()
			const plan = event.claude.plan ?? 'Claude'
			$('engine-blurb').textContent =
				`Everything Bol thinks and does runs in a Claude Code session through the Claude Agent SDK, on your ${plan} subscription. No API key is used.`
			$('claude-path').textContent =
				event.claude.path == null ? 'Not found on your PATH' : shortPath({ path: event.claude.path })
			$('claude-version').textContent = event.claude.version == null ? '—' : `v${event.claude.version}`
			const account = $('claude-account')
			account.textContent = event.claude.path == null ? 'Claude Code is not installed' : `${plan} · signed in`
			account.className = event.claude.path == null ? 'dot bad' : 'dot'
			$('app-version').textContent = `Bol ${event.version}`
			$('about-version').textContent = event.version
			$('file-config').textContent = shortPath({ path: event.files.config })
			$('file-memory').textContent = shortPath({ path: event.files.memory })
			$('file-mcp').textContent = shortPath({ path: event.files.mcp })
			$('file-log').textContent = shortPath({ path: event.files.log })
			isLoading = false
			break
		}
		case 'brain': {
			const state = $('brain-state')
			state.textContent = event.state === 'ready' ? 'Ready' : 'Restarting…'
			state.className = event.state === 'ready' ? 'dot' : 'dot warn'
			break
		}
		case 'plan':
			drawPlan({ event })
			break
		case 'dictations':
			drawDictations({ records: event.records })
			break
		case 'memories':
			memories = event.items
			armed = null
			drawMemories()
			break
		default:
			break
	}
})

// Controls ────────────────────────────────────────────────────────────────────

const hotkey = $<HTMLInputElement>('hotkey')
hotkey.addEventListener('change', () => save({ change: { hotkey: hotkey.value.trim() } }))

$<HTMLSelectElement>('model').addEventListener('change', (e) =>
	save({ change: { model: (e.target as HTMLSelectElement).value as Config['model'] } }),
)
$<HTMLSelectElement>('effort').addEventListener('change', (e) =>
	save({ change: { effort: (e.target as HTMLSelectElement).value as Config['effort'] } }),
)
$<HTMLInputElement>('screen').addEventListener('change', (e) =>
	save({ change: { isScreenEnabled: (e.target as HTMLInputElement).checked } }),
)
$<HTMLInputElement>('chrome').addEventListener('change', (e) =>
	save({ change: { isChromeEnabled: (e.target as HTMLInputElement).checked } }),
)
$<HTMLInputElement>('login').addEventListener('change', (e) =>
	send({ input: { type: 'launchAtLogin', isOn: (e.target as HTMLInputElement).checked } }),
)
$<HTMLInputElement>('dictation').addEventListener('change', (e) =>
	save({ change: { isDictationEnabled: (e.target as HTMLInputElement).checked } }),
)
$<HTMLSelectElement>('dictation-key').addEventListener('change', (e) =>
	save({ change: { dictationKey: (e.target as HTMLSelectElement).value } }),
)
$<HTMLSelectElement>('dictation-delivery').addEventListener('change', (e) =>
	save({ change: { dictationDelivery: (e.target as HTMLSelectElement).value as Config['dictationDelivery'] } }),
)
$<HTMLInputElement>('speech').addEventListener('change', (e) =>
	save({ change: { isSpeechEnabled: (e.target as HTMLInputElement).checked } }),
)
$<HTMLSelectElement>('voice').addEventListener('change', (e) => {
	const value = (e.target as HTMLSelectElement).value
	save({ change: { voice: value === '' ? null : value } })
})

// Sliders write their number as they move and only save when let go.
const hold = $<HTMLInputElement>('dictation-hold')
hold.addEventListener('input', () => ($('dictation-hold-value').textContent = `${hold.value}ms`))
hold.addEventListener('change', () => save({ change: { dictationMinimumHoldMs: Number(hold.value) } }))

const rate = $<HTMLInputElement>('rate')
rate.addEventListener('input', () => ($('rate-value').textContent = `${Number(rate.value).toFixed(2)}×`))
rate.addEventListener('change', () => save({ change: { speechRate: Number(rate.value) } }))

$<HTMLInputElement>('memory-search').addEventListener('input', () => drawMemories())

$<HTMLButtonElement>('test-voice').addEventListener('click', () => {
	speechSynthesis.cancel()
	const utterance = new SpeechSynthesisUtterance($<HTMLInputElement>('sample').value)
	const chosen = speechSynthesis
		.getVoices()
		.find((available) => available.name === $<HTMLSelectElement>('voice').value)
	if (chosen != null) utterance.voice = chosen
	utterance.rate = Number(rate.value)
	speechSynthesis.speak(utterance)
})

$<HTMLButtonElement>('pick-workspace').addEventListener('click', () => send({ input: { type: 'pickWorkspace' } }))
$<HTMLButtonElement>('refresh-plan').addEventListener('click', () => send({ input: { type: 'plan' } }))
$<HTMLButtonElement>('open-usage').addEventListener('click', () => send({ input: { type: 'open', what: 'usage' } }))
$<HTMLButtonElement>('open-sound').addEventListener('click', () => send({ input: { type: 'open', what: 'sound' } }))
$<HTMLButtonElement>('open-memory').addEventListener('click', () => send({ input: { type: 'open', what: 'memory' } }))
$<HTMLButtonElement>('refresh-memories').addEventListener('click', () => send({ input: { type: 'memories' } }))
$<HTMLButtonElement>('clear-dictations').addEventListener('click', () => send({ input: { type: 'clearDictations' } }))
$<HTMLButtonElement>('new-conversation').addEventListener('click', () =>
	send({ input: { type: 'brain', action: 'reset' } }),
)
$<HTMLButtonElement>('restart-brain').addEventListener('click', () =>
	send({ input: { type: 'brain', action: 'restart' } }),
)
$<HTMLButtonElement>('talk').addEventListener('click', () => send({ input: { type: 'talk' } }))

for (const button of document.querySelectorAll<HTMLButtonElement>('#files button[data-open]')) {
	const what = button.dataset['open'] as 'config' | 'memory' | 'mcp' | 'log'
	button.addEventListener('click', () => send({ input: { type: 'open', what } }))
}

speechSynthesis.addEventListener('voiceschanged', fillVoices)
setInterval(drawUpdated, CLOCK_MS)
setInterval(() => send({ input: { type: 'plan' } }), USAGE_REFRESH_MS)
send({ input: { type: 'ready' } })
send({ input: { type: 'plan' } })
