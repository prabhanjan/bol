/// <reference lib="dom" />
// The settings window: a sidebar of panes over the same cards and rows the Mac app uses
// (src/swift/settings/). Every control saves as you change it — there is no Save button to forget.

import type { Config } from '../main/config'
import type {
	CaptureItem,
	CommandDraft,
	CommandItem,
	DictationRecord,
	McpServerStatus,
	MemoryItem,
	SettingsEvent,
	SettingsInput,
	SkillItem,
} from '../main/ipc'
import type { HealthItem } from '../main/health'
import type { McpEntry } from '../main/mcp-config'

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
/** The buttons the bar can draw, in the order it draws them. Settings only chooses which. */
const ACTION_BUTTONS = ['task', 'memory', 'ask'] as const

let current: Config | null = null
/** True while the host's values are being written into the controls, so that does not look like an edit. */
let isLoading = false
/** Where the host found vox, or null if it did not: the Voice pane says so rather than failing quietly. */
let voxPath: string | null = null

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
	if (name === 'history') send({ input: { type: 'captures' } })
	if (name === 'cost') send({ input: { type: 'spend' } })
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
		item.append(body, copyButton({ text: record.text }))
		list.append(item)
	}
}

// History ─────────────────────────────────────────────────────────────────────

/** What each route is called where you can see it, and the colour that goes with it. */
const ROUTE_NAMES: Record<CaptureItem['route'], string> = {
	dictate: 'Dictation',
	copy: 'Copied',
	task: 'Task',
	memory: 'Memory',
	ask: 'Claude',
	command: 'Command',
	discard: 'Dropped',
}

let captures: CaptureItem[] = []
let historyFilter = 'all'
/** The capture whose Forget button is armed: a second click drops it. */
let armedCapture: string | null = null

/** A copy button that says it copied. The one thing this pane exists for, so it gets to be obvious. */
function copyButton({ text }: { text: string }): HTMLButtonElement {
	const copy = element({ tag: 'button', className: 'icon' })
	copy.title = 'Copy'
	copy.append(icon({ name: 'copy' }))
	copy.addEventListener('click', () => {
		send({ input: { type: 'copy', text } })
		copy.textContent = ''
		copy.append(icon({ name: 'check' }))
		setTimeout(() => {
			copy.textContent = ''
			copy.append(icon({ name: 'copy' }))
		}, 1_200)
	})
	return copy
}

function drawCaptures() {
	const query = $<HTMLInputElement>('history-search').value.trim().toLowerCase()
	const shown = captures.filter(
		(capture) =>
			(historyFilter === 'all' || capture.route === historyFilter) &&
			(query === '' || capture.text.toLowerCase().includes(query)),
	)
	$('history-count').textContent =
		captures.length === 0 ? 'History' : `${shown.length} of ${captures.length} captured`
	const list = $('history')
	list.textContent = ''
	if (shown.length === 0) {
		list.append(
			emptyNote({
				text: captures.length === 0 ? 'Nothing heard yet' : 'Nothing here matches that',
			}),
		)
		return
	}
	for (const capture of shown) {
		const item = element({ tag: 'div', className: 'item' })
		const body = element({ tag: 'div', className: 'body' })
		// A dropped capture usually has no words at all, so the reason has to stand in for them.
		const said = capture.text === '' ? 'Nothing was heard' : capture.text
		const words = element({ tag: 'b', text: said })
		words.title = said
		const meta = element({ tag: 'div', className: 'meta' })
		const label = capture.command == null ? ROUTE_NAMES[capture.route] : `Command · ${capture.command}`
		meta.append(element({ tag: 'span', className: `tag ${capture.route}`, text: label }))
		if (capture.source === 'dictation') meta.append(element({ tag: 'span', text: 'held the key' }))
		if (capture.reason !== '') meta.append(element({ tag: 'span', text: capture.reason }))
		meta.append(element({ tag: 'span', text: when({ at: capture.at }) }))
		body.append(words, meta)

		const controls = element({ tag: 'div', className: 'controls' })
		if (capture.text !== '') {
			controls.append(copyButton({ text: capture.text }))
			const again = element({ tag: 'button', className: 'icon' })
			// Back through the router: a phrase runs its command again, anything else reaches Claude.
			again.title = capture.route === 'command' ? 'Run it again' : 'Send it to Claude'
			again.append(icon({ name: capture.route === 'command' ? 'play' : 'sparkle' }))
			again.addEventListener('click', () => send({ input: { type: 'again', text: capture.text } }))
			controls.append(again)
		}
		const isArmed = armedCapture === capture.at
		const forget = element({ tag: 'button', className: isArmed ? 'icon armed' : 'icon' })
		// Armed, it says so in words: a trash icon that means it this time looks exactly like one that does not.
		forget.title = isArmed ? 'Click again to forget it' : 'Forget this'
		forget.append(icon({ name: 'trash' }))
		forget.addEventListener('click', () => {
			if (armedCapture === capture.at) {
				armedCapture = null
				send({ input: { type: 'forgetCapture', at: capture.at } })
				return
			}
			armedCapture = capture.at
			drawCaptures()
			setTimeout(() => {
				if (armedCapture !== capture.at) return
				armedCapture = null
				drawCaptures()
			}, 3_000)
		})
		controls.append(forget)
		item.append(body, controls)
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
		const title = element({ tag: 'div', className: 'title' })
		title.append(element({ tag: 'b', text: memory.name }))
		if (memory.type !== '') title.append(element({ tag: 'span', className: 'badge', text: memory.type }))
		body.append(
			title,
			element({
				tag: 'span',
				text: memory.description === '' ? shortPath({ path: memory.file }) : memory.description,
			}),
		)
		const open = element({ tag: 'button', className: 'icon' })
		open.title = 'Open the file'
		open.append(icon({ name: 'external' }))
		open.addEventListener('click', () => send({ input: { type: 'openMemory', file: memory.file } }))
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
		const controls = element({ tag: 'div', className: 'controls' })
		controls.append(open, forget)
		item.append(body, controls)
		list.append(item)
	}
}

// Health ─────────────────────────────────────────────────────────────────────

const HEALTH_ICONS: Record<HealthItem['id'], string> = {
	claudeCode: 'terminal',
	claudeAccount: 'person',
	speechToText: 'mic',
	planUsage: 'chart',
}

let healthCheckedAt: number | null = null

function drawChecked() {
	if (healthCheckedAt == null) return
	const seconds = Math.round((Date.now() - healthCheckedAt) / 1_000)
	$('health-checked').textContent = seconds < 45 ? 'Checked just now' : `Checked ${Math.round(seconds / 60)}m ago`
}

function drawHealth({ event }: { event: Extract<SettingsEvent, { type: 'health' }> }) {
	healthCheckedAt = event.checkedAt == null ? null : Date.parse(event.checkedAt)
	drawChecked()
	if (event.isChecking) $('health-checked').textContent = 'Checking…'
	const card = $('health')
	card.textContent = ''
	if (event.items.length === 0) {
		card.append(emptyNote({ text: event.isChecking ? 'Checking…' : 'Not checked yet' }))
		$('health-note').textContent = ''
		return
	}
	for (const item of event.items) {
		const row = element({ tag: 'div', className: 'row' })
		const label = element({ tag: 'div', className: 'label' })
		const name = element({ tag: 'div' })
		name.append(element({ tag: 'b', text: item.title }))
		label.append(icon({ name: HEALTH_ICONS[item.id] }), name)
		const control = element({ tag: 'div', className: 'control' })
		// A problem in something Bol cannot work without is red; the rest only warns.
		const tone = item.isOk === true ? '' : item.isEssential ? ' bad' : ' warn'
		control.append(element({ tag: 'span', className: `dot${tone}`, text: item.text }))
		row.append(label, control)
		card.append(row)
	}
	const listening = event.items.find((item) => item.id === 'speechToText')
	$('health-note').textContent =
		listening?.isOk === false
			? "Listening uses the speech-to-text behind Claude Code's /voice, which isn't a public Anthropic API and can change without notice."
			: ''
}

// Instructions ────────────────────────────────────────────────────────────────

let prompts: { defaultText: string; customText: string | null } | null = null
/** Filled once, when the instructions first arrive: a redraw must never take over what is being typed. */
let isPromptLoaded = false

/** What the brain is running right now. */
function appliedPrompt(): string {
	return prompts?.customText ?? prompts?.defaultText ?? ''
}

function drawPromptState() {
	const text = $<HTMLTextAreaElement>('prompt').value
	const trimmed = text.trim()
	const isDirty = isPromptLoaded && trimmed !== appliedPrompt()
	const isDefault = trimmed === (prompts?.defaultText ?? '')
	$('prompt-count').textContent = `${text.length} characters`
	$<HTMLButtonElement>('prompt-reset').disabled = isDefault
	$<HTMLButtonElement>('prompt-discard').disabled = !isDirty
	$<HTMLButtonElement>('prompt-apply').disabled = !isDirty
	const badge = $('prompt-badge')
	badge.textContent = isDirty ? 'Unsaved changes' : prompts?.customText == null ? 'Default' : 'Customized'
	badge.className = isDirty ? 'dot warn' : prompts?.customText == null ? 'dot idle' : 'dot'
}

function drawPrompts({ event }: { event: Extract<SettingsEvent, { type: 'prompts' }> }) {
	prompts = { defaultText: event.defaultText, customText: event.customText }
	const field = $<HTMLTextAreaElement>('prompt')
	// Applying rewrites the file, so the editor follows it back to whatever was saved.
	if (!isPromptLoaded || field.value.trim() === appliedPrompt() || field.value.trim() === '') {
		field.value = appliedPrompt()
		isPromptLoaded = true
	}
	drawPromptState()
}

// MCP servers ─────────────────────────────────────────────────────────────────

type McpState = {
	entries: McpEntry[]
	servers: McpServerStatus[]
	problems: { name: string; error: string }[]
	signingIn: string[]
	error: string | null
}

let mcp: McpState = { entries: [], servers: [], problems: [], signingIn: [], error: null }
/** The server whose Remove button is armed: a second click deletes it from mcp.json. */
let armedServer: string | null = null

function mcpDetail({ status, name, isSigningIn }: { status?: McpServerStatus; name: string; isSigningIn: boolean }) {
	if (status == null) return { text: 'Not loaded yet', tone: '' }
	switch (status.status) {
		case 'connected':
			return { text: status.tools == null ? 'Connected' : `Connected · ${status.tools} tools`, tone: '' }
		case 'needs-auth':
			return {
				text: isSigningIn
					? 'Waiting for you to finish signing in, in your browser…'
					: `Needs sign-in. You can also say “sign me in to ${name}”`,
				tone: ' warn',
			}
		case 'failed':
			return { text: `Failed: ${status.error ?? "couldn't connect"}`, tone: ' bad' }
		case 'pending':
			return { text: 'Connecting…', tone: '' }
		default:
			return { text: status.status, tone: '' }
	}
}

function serverRow({
	name,
	kind,
	summary,
	status,
	problem,
	isEnabled,
	isMine,
}: {
	name: string
	kind: string | null
	summary: string
	status?: McpServerStatus
	problem?: string
	isEnabled: boolean
	isMine: boolean
}): HTMLElement {
	const item = element({ tag: 'div', className: 'item' })
	const isSigningIn = mcp.signingIn.includes(name)
	const detail =
		problem != null ? { text: `Not loaded: ${problem}`, tone: ' warn' } : mcpDetail({ status, name, isSigningIn })
	const dotTone = !isEnabled
		? ' idle'
		: problem != null
			? ' warn'
			: status == null || status.status === 'pending'
				? ' pending'
				: detail.tone
	const dot = element({ tag: 'span', className: `dot${dotTone}` })
	const body = element({ tag: 'div', className: 'body' })
	const title = element({ tag: 'div', className: 'title' })
	title.append(element({ tag: 'b', text: name }))
	if (kind != null) title.append(element({ tag: 'span', className: 'badge', text: kind }))
	body.append(title)
	if (summary !== '') body.append(element({ tag: 'span', className: 'mono', text: summary }))
	body.append(
		element({
			tag: 'span',
			className: `detail${isEnabled ? detail.tone : ''}`,
			text: isEnabled ? detail.text : 'Off',
		}),
	)
	const controls = element({ tag: 'div', className: 'controls' })
	if (isEnabled && status?.status === 'needs-auth') {
		const signIn = element({
			tag: 'button',
			className: 'btn primary',
			text: isSigningIn ? 'Open Again' : 'Sign In',
		})
		signIn.addEventListener('click', () => send({ input: { type: 'mcpSignIn', name } }))
		controls.append(signIn)
	}
	if (isMine) {
		const toggle = element({ tag: 'label', className: 'switch' })
		const box = element({ tag: 'input' })
		box.type = 'checkbox'
		box.checked = isEnabled
		box.addEventListener('change', () => send({ input: { type: 'mcpEnabled', name, isEnabled: box.checked } }))
		toggle.append(box, element({ tag: 'span' }))
		const remove = element({ tag: 'button', className: 'btn', text: armedServer === name ? 'Sure?' : 'Remove' })
		remove.addEventListener('click', () => {
			if (armedServer === name) {
				armedServer = null
				send({ input: { type: 'mcpRemove', name } })
				return
			}
			armedServer = name
			drawMcp()
			setTimeout(() => {
				if (armedServer !== name) return
				armedServer = null
				drawMcp()
			}, 3_000)
		})
		controls.append(toggle, remove)
	}
	item.append(dot, body, controls)
	return item
}

function drawMcp() {
	const list = $('mcp')
	list.textContent = ''
	const mine = new Set(mcp.entries.map((entry) => entry.name))
	// Servers the brain reports that aren't in mcp.json: Claude Code's own and claude.ai connectors.
	const others = mcp.servers.filter((server) => !mine.has(server.name) && server.source !== 'dynamic')
	for (const entry of mcp.entries) {
		list.append(
			serverRow({
				name: entry.name,
				kind: entry.kind,
				summary: entry.summary,
				status: entry.isEnabled ? mcp.servers.find((server) => server.name === entry.name) : undefined,
				problem: mcp.problems.find((problem) => problem.name === entry.name)?.error,
				isEnabled: entry.isEnabled,
				isMine: true,
			}),
		)
	}
	for (const server of others) {
		list.append(
			serverRow({
				name: server.name,
				kind: null,
				summary: server.source == null ? 'From Claude Code' : `From ${server.source}`,
				status: server,
				isEnabled: true,
				isMine: false,
			}),
		)
	}
	if (mcp.entries.length === 0 && others.length === 0) {
		list.append(
			emptyNote({ text: "No servers yet. Paste a config from Claude Desktop, Cursor or a server's README." }),
		)
	}
	const fileProblem = mcp.problems.find((problem) => problem.name === 'mcp.json')?.error
	const warning = mcp.error ?? (fileProblem == null ? null : `mcp.json ${fileProblem}`)
	if (warning != null) list.append(element({ tag: 'div', className: 'warning', text: warning }))
}

// Skills ──────────────────────────────────────────────────────────────────────

let skills: SkillItem[] = []
let isShowingAllSkills = false
/** How many skills a card shows before it offers the rest. */
const SKILLS_SHOWN = 6

// Spoken commands ─────────────────────────────────────────────────────────────

let commands: { items: CommandItem[]; error: string | null } = { items: [], error: null }
/** The command being edited, and the name it had when editing started; null `was` means a new one. */
let editing: { was: string | null; draft: CommandDraft } | null = null
/** Waiting to hear whether the last save took. A save that did not leaves the form up as it was. */
let isSavingCommand = false
/** One click away from deleting a command, so the second click is a deliberate one. */
let armedCommand: string | null = null

function blankCommand(): CommandDraft {
	return { name: '', say: [], needsConfirmation: false, action: { kind: 'open', target: '' } }
}

/** A labelled control in the command form. */
function field({ label, control }: { label: string; control: HTMLElement }): HTMLElement {
	const wrap = element({ tag: 'label', className: 'field' })
	wrap.append(element({ tag: 'span', text: label }), control)
	return wrap
}

function textBox({
	value,
	placeholder,
	onInput,
}: {
	value: string
	placeholder: string
	onInput: (text: string) => void
}): HTMLInputElement {
	const input = element({ tag: 'input' })
	input.type = 'text'
	input.value = value
	input.placeholder = placeholder
	input.addEventListener('input', () => onInput(input.value))
	return input
}

/**
 * The form stands in for the row it is editing, and reads and writes `editing.draft` directly -- so a
 * redraw (changing the kind, a save that was refused) never loses what has been typed into it.
 */
function commandForm({ state }: { state: { was: string | null; draft: CommandDraft } }): HTMLElement {
	const draft = state.draft
	const form = element({ tag: 'div', className: 'editor' })
	form.append(
		field({
			label: 'Name',
			control: textBox({
				value: draft.name,
				placeholder: 'open-hosts',
				onInput: (written) => {
					draft.name = written
				},
			}),
		}),
	)

	const phrases = element({ tag: 'textarea' })
	phrases.spellcheck = false
	phrases.value = draft.say.join('\n')
	phrases.addEventListener('input', () => {
		draft.say = phrases.value
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line !== '')
	})
	form.append(field({ label: 'What you say \u2014 one phrase per line', control: phrases }))

	const kind = element({ tag: 'select' })
	for (const [value, label] of [
		['open', 'Open a file, folder, app or URL'],
		['run', 'Run a PowerShell command line'],
	] as const) {
		const option = element({ tag: 'option', text: label })
		option.value = value
		kind.append(option)
	}
	kind.value = draft.action.kind
	kind.addEventListener('change', () => {
		draft.action = kind.value === 'run' ? { kind: 'run', command: '', cwd: null } : { kind: 'open', target: '' }
		drawCommands()
	})
	form.append(field({ label: 'What it does', control: kind }))

	if (draft.action.kind === 'open') {
		const action = draft.action
		form.append(
			field({
				label: 'What to open',
				control: textBox({
					value: action.target,
					placeholder: 'C:\\Windows\\System32\\drivers\\etc\\hosts',
					onInput: (written) => {
						action.target = written
					},
				}),
			}),
		)
	} else {
		const action = draft.action
		form.append(
			field({
				label: 'Command line',
				control: textBox({
					value: action.command,
					placeholder: 'bol-task.ps1 {{rest}}',
					onInput: (written) => {
						action.command = written
					},
				}),
			}),
		)
		form.append(
			field({
				label: 'Run it in',
				control: textBox({
					value: action.cwd ?? '',
					placeholder: 'your home folder',
					onInput: (written) => {
						action.cwd = written.trim() === '' ? null : written
					},
				}),
			}),
		)
	}

	const asks = element({ tag: 'input' })
	asks.type = 'checkbox'
	asks.checked = draft.needsConfirmation
	asks.addEventListener('change', () => {
		draft.needsConfirmation = asks.checked
	})
	const asksField = element({ tag: 'label', className: 'field inline' })
	asksField.append(asks, element({ tag: 'span', text: 'Ask before it runs' }))
	form.append(asksField)

	const buttons = element({ tag: 'div', className: 'form-actions' })
	const keep = element({ tag: 'button', className: 'btn', text: 'Save' })
	keep.addEventListener('click', () => {
		isSavingCommand = true
		send({ input: { type: 'saveCommand', was: state.was, command: draft } })
	})
	const drop = element({ tag: 'button', className: 'btn', text: 'Cancel' })
	drop.addEventListener('click', () => {
		editing = null
		commands = { ...commands, error: null }
		drawCommands()
	})
	buttons.append(keep, drop)
	form.append(buttons)
	return form
}

function commandRow({ command }: { command: CommandItem }): HTMLElement {
	const item = element({ tag: 'div', className: 'item' })
	const body = element({ tag: 'div', className: 'body' })
	body.append(element({ tag: 'b', text: command.name }))
	body.append(element({ tag: 'span', text: command.does }))
	// The phrases are the whole point of the row: they are what you have to remember to say.
	const phrases = element({ tag: 'div', className: 'phrases' })
	for (const said of command.say) phrases.append(element({ tag: 'kbd', text: said }))
	if (command.needsConfirmation) phrases.append(element({ tag: 'span', text: 'asks first' }))
	body.append(phrases)
	const controls = element({ tag: 'div', className: 'controls' })
	const change = element({ tag: 'button', className: 'icon' })
	change.title = 'Change this command'
	change.append(icon({ name: 'note' }))
	change.addEventListener('click', () => {
		armedCommand = null
		editing = {
			was: command.name,
			draft: {
				name: command.name,
				say: [...command.say],
				needsConfirmation: command.needsConfirmation,
				action: { ...command.action },
			},
		}
		drawCommands()
	})
	const isArmed = armedCommand === command.name
	const remove = element({ tag: 'button', className: 'icon' })
	remove.title = isArmed ? 'Click again to delete it' : 'Delete this command'
	remove.classList.toggle('armed', isArmed)
	remove.append(icon({ name: 'trash' }))
	remove.addEventListener('click', () => {
		if (!isArmed) {
			armedCommand = command.name
			drawCommands()
			return
		}
		armedCommand = null
		send({ input: { type: 'removeCommand', name: command.name } })
	})
	controls.append(change, remove)
	item.append(icon({ name: 'terminal' }), body, controls)
	return item
}

function drawCommands() {
	const card = $('commands')
	card.textContent = ''
	// Shown above the list rather than instead of it: the form holding what you typed is still there.
	if (commands.error != null) {
		card.append(element({ tag: 'div', className: 'warning', text: commands.error }))
	}
	if (editing != null && editing.was == null) card.append(commandForm({ state: editing }))
	for (const command of commands.items) {
		if (editing != null && editing.was === command.name) card.append(commandForm({ state: editing }))
		else card.append(commandRow({ command }))
	}
	if (commands.items.length === 0 && editing == null) {
		card.append(emptyNote({ text: 'No commands yet. Add one, then say it.' }))
	}
}

// The dictionary ──────────────────────────────────────────────────────────────

/**
 * One word Bol should know, as this pane thinks of it: the word itself, and anything the recognizer has
 * actually been heard to write instead of it. The config keeps pairs (dictionary.ts), but a pair is the
 * mechanism rather than the thing. What a person has is a list of words -- and the word is also what is
 * sent to the recognizer as a key term, so that it stops guessing in the first place (stt-claude.ts),
 * which is the half that no correction afterwards can do.
 */
type Word = { word: string; heard: string[] }

let words: Word[] = []
/** The word being edited; `at` is null for one that is not in the list yet. */
let editingWord: { at: number | null; draft: Word } | null = null

/** Pairs read as words: a word maps to itself, and every other `from` is something it was heard as. */
function wordsFrom({ entries }: { entries: { from: string; to: string }[] }): Word[] {
	const byWord = new Map<string, Word>()
	for (const entry of entries) {
		const found = byWord.get(entry.to) ?? { word: entry.to, heard: [] }
		if (entry.from.trim().toLowerCase() !== entry.to.trim().toLowerCase()) found.heard.push(entry.from)
		byWord.set(entry.to, found)
	}
	return [...byWord.values()]
}

/** Words written back as pairs: the self-map is what fixes capitals, and each mishearing points at it. */
function entriesFrom({ list }: { list: Word[] }): { from: string; to: string }[] {
	const entries: { from: string; to: string }[] = []
	for (const one of list) {
		const word = one.word.trim()
		if (word === '') continue
		entries.push({ from: word.toLowerCase(), to: word })
		for (const heard of one.heard) {
			const from = heard.trim().toLowerCase()
			if (from === '' || from === word.toLowerCase()) continue
			entries.push({ from, to: word })
		}
	}
	return entries
}

function saveWords() {
	save({ change: { dictionary: entriesFrom({ list: words }) } })
}

/**
 * The form for one word. It reads and writes `editingWord.draft` in place, like the command editor, so a
 * redraw never takes what has been typed into it.
 */
function wordForm({ state }: { state: { at: number | null; draft: Word } }): HTMLElement {
	const draft = state.draft
	const form = element({ tag: 'div', className: 'editor' })
	const box = textBox({
		value: draft.word,
		placeholder: 'Reyansh',
		onInput: (text) => {
			draft.word = text
		},
	})
	form.append(field({ label: 'Word, spelled the way you want it written', control: box }))

	const heard = element({ tag: 'textarea' })
	heard.spellcheck = false
	heard.value = draft.heard.join('\n')
	heard.addEventListener('input', () => {
		draft.heard = heard.value
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line !== '')
	})
	form.append(field({ label: 'Also heard as — one per line, and only what it has really written', control: heard }))

	const actions = element({ tag: 'div', className: 'form-actions' })
	const keep = element({ tag: 'button', className: 'btn primary', text: 'Save' })
	keep.addEventListener('click', () => {
		if (draft.word.trim() === '') return
		if (state.at == null) words.push(draft)
		else words[state.at] = draft
		editingWord = null
		saveWords()
		drawDictionary()
	})
	const cancel = element({ tag: 'button', className: 'btn', text: 'Cancel' })
	cancel.addEventListener('click', () => {
		editingWord = null
		drawDictionary()
	})
	actions.append(keep, cancel)
	if (state.at != null) {
		const at = state.at
		const remove = element({ tag: 'button', className: 'btn spacer', text: 'Remove' })
		remove.addEventListener('click', () => {
			words.splice(at, 1)
			editingWord = null
			saveWords()
			drawDictionary()
		})
		actions.append(remove)
	}
	form.append(actions)
	// Straight into the box: nobody opens this without a word in mind.
	setTimeout(() => box.focus(), 0)
	return form
}

function wordCard({ one, at }: { one: Word; at: number }): HTMLElement {
	const card = element({ tag: 'button', className: 'word' })
	card.type = 'button'
	card.append(icon({ name: 'note' }), element({ tag: 'span', className: 'text', text: one.word }))
	if (one.heard.length > 0) {
		card.append(element({ tag: 'span', className: 'also', text: one.heard.join(', ') }))
		card.title = `Also heard as ${one.heard.join(', ')}`
	}
	card.addEventListener('click', () => {
		// A copy, so Cancel leaves the word as it was.
		editingWord = { at, draft: { word: one.word, heard: [...one.heard] } }
		drawDictionary()
	})
	return card
}

function drawDictionary() {
	const editor = $('word-editor')
	editor.textContent = ''
	editor.hidden = editingWord == null
	if (editingWord != null) editor.append(wordForm({ state: editingWord }))
	const grid = $('dictionary')
	grid.textContent = ''
	if (words.length === 0 && editingWord == null) {
		grid.append(emptyNote({ text: 'No words yet. Add one, then say it.' }))
		return
	}
	words.forEach((one, at) => {
		// The one being edited is the form above, not a card as well.
		if (editingWord?.at === at) return
		grid.append(wordCard({ one, at }))
	})
}

function drawSkills() {
	const card = $('skills')
	card.textContent = ''
	if (skills.length === 0) {
		card.append(emptyNote({ text: "No skills found yet. They're listed once Bol has started." }))
		return
	}
	const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name))
	for (const skill of isShowingAllSkills ? sorted : sorted.slice(0, SKILLS_SHOWN)) {
		const item = element({ tag: 'div', className: 'item' })
		const body = element({ tag: 'div', className: 'body' })
		body.append(element({ tag: 'b', text: skill.name }))
		if (skill.description !== '') body.append(element({ tag: 'span', text: skill.description }))
		item.append(icon({ name: 'wand' }), body)
		card.append(item)
	}
	if (sorted.length > SKILLS_SHOWN) {
		const more = element({ tag: 'div', className: 'actions' })
		const button = element({
			tag: 'button',
			className: 'btn',
			text: isShowingAllSkills ? 'Show fewer' : `Show all ${sorted.length}`,
		})
		button.addEventListener('click', () => {
			isShowingAllSkills = !isShowingAllSkills
			drawSkills()
		})
		more.append(button)
		card.append(more)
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

// Microphones ────────────────────────────────────────────────────────────────

// Like the voices, the microphones are the system's, so the list is built here. One that is chosen but
// not plugged in stays in the list, marked, so the setting is not silently changed by unplugging it.
async function fillMicrophones() {
	const select = $<HTMLSelectElement>('microphone')
	const chosen = current?.microphone ?? null
	const devices = await navigator.mediaDevices.enumerateDevices()
	const names = [
		...new Set(
			devices
				.filter((device) => device.kind === 'audioinput' && device.deviceId !== 'default')
				.filter((device) => device.deviceId !== 'communications' && device.label !== '')
				.map((device) => device.label),
		),
	]
	select.textContent = ''
	const auto = element({ tag: 'option', text: 'Windows default' })
	auto.value = ''
	select.append(auto)
	for (const name of names) {
		const option = element({ tag: 'option', text: name })
		option.value = name
		select.append(option)
	}
	if (chosen != null && !names.includes(chosen)) {
		const missing = element({ tag: 'option', text: `${chosen} (not connected)` })
		missing.value = chosen
		select.append(missing)
	}
	select.value = chosen ?? ''
}

navigator.mediaDevices.addEventListener('devicechange', () => void fillMicrophones())
$<HTMLSelectElement>('microphone').addEventListener('change', (e) => {
	const value = (e.target as HTMLSelectElement).value
	save({ change: { microphone: value === '' ? null : value } })
})

// Voice engine ────────────────────────────────────────────────────────────────
// Two engines, one pane. The Windows voices and vox share nothing but the sample button, so each keeps
// its own rows and only the chosen engine's are shown.

/** Show the rows and notes belonging to `engine`, and hide the other engine's. */
function showEngine({ engine }: { engine: Config['voiceEngine'] }) {
	for (const row of document.querySelectorAll<HTMLElement>('[data-engine]')) {
		row.classList.toggle('is-off', row.dataset['engine'] !== engine)
	}
}

/** What the vox note says, which is mostly about whether vox is on this PC at all. */
function drawVoxNote() {
	$('vox-note').textContent =
		voxPath == null
			? 'vox is not installed, so replies are read by the Windows voice. Build it and run its scripts/install-shim.ps1, or put its path in bol.json.'
			: `A 4.5M-parameter model running on this PC, from ${shortPath({ path: voxPath })}. Replies that are not English are read by the Windows voice instead.`
}

// The sample. A Windows voice is spoken here, because `speechSynthesis` is here; vox runs as a child of
// the host, so its audio arrives as PCM the way a reply's does, and is played the same way.

/** Its own context, at vox's rate, so nothing is resampled. */
let sampler: AudioContext | null = null
/** The instant, on the sampler's clock, that the next piece should begin. */
let sampleAt = 0

function playSample({ pcm, sampleRate }: { pcm: ArrayBuffer; sampleRate: number }) {
	const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2))
	if (samples.length === 0) return
	try {
		sampler ??= new AudioContext({ sampleRate })
		void sampler.resume()
		const context = sampler
		const buffer = context.createBuffer(1, samples.length, sampleRate)
		const channel = buffer.getChannelData(0)
		// 32768, not 32767: the negative rail is -32768, and the positive one would push troughs past -1.
		for (let i = 0; i < samples.length; i += 1) channel[i] = (samples[i] ?? 0) / 32768
		const source = context.createBufferSource()
		source.buffer = buffer
		source.connect(context.destination)
		// Never behind the clock: a start already in the past plays at once, over what is still sounding.
		sampleAt = Math.max(sampleAt, context.currentTime)
		source.start(sampleAt)
		sampleAt += buffer.duration
	} catch {
		// Nothing to play it with. `sampleEnd` frees the button either way.
	}
}

/** Drop whatever a previous press left sounding, and let the button be pressed again. */
function stopSample() {
	sampleAt = 0
	// Suspending silences what is scheduled without the cost of remaking the context for the next press.
	if (sampler != null) void sampler.suspend().then(() => sampler?.resume())
	speechSynthesis.cancel()
	$<HTMLButtonElement>('test-voice').disabled = false
}

// Host events ─────────────────────────────────────────────────────────────────

window.bolSettings.onEvent((event) => {
	switch (event.type) {
		case 'config': {
			isLoading = true
			current = event.config
			refused = event.refusedHotkeys
			$('hotkey-note').textContent =
				refused.length === 0
					? 'Press any of these anywhere to open the voice bar'
					: 'Another app has claimed one of these. Try a different one.'
			drawHotkeys()
			drawTalkKeys({ accelerator: event.config.hotkeys[0] ?? '' })
			$<HTMLSelectElement>('model').value = event.config.model
			$<HTMLSelectElement>('effort').value = event.config.effort
			$<HTMLInputElement>('screen').checked = event.config.isScreenEnabled
			$<HTMLInputElement>('chrome').checked = event.config.isChromeEnabled
			$<HTMLInputElement>('login').checked = event.isLaunchAtLogin
			home = event.home
			$('workspace-path').textContent = shortPath({ path: event.config.workspaceDir ?? event.workspaceDefault })
			for (const name of ACTION_BUTTONS) {
				$<HTMLInputElement>(`action-${name}`).checked = event.config.actionButtons.includes(name)
			}
			$<HTMLInputElement>('task-endpoint').value = event.config.taskEndpoint ?? ''
			$<HTMLInputElement>('task-token').value = event.config.taskToken ?? ''
			$<HTMLTextAreaElement>('memory-instruction').value = event.config.memoryInstruction
			if (
				editingWord == null &&
				JSON.stringify(event.config.dictionary) !== JSON.stringify(entriesFrom({ list: words }))
			) {
				words = wordsFrom({ entries: event.config.dictionary })
				drawDictionary()
			}
			$<HTMLInputElement>('ticks').checked = event.config.isTickEnabled
			$<HTMLInputElement>('tidy').checked = event.config.isTidyEnabled
			$<HTMLInputElement>('tidy-lean').checked = event.config.isTidyLeanPrompt
			$<HTMLSelectElement>('tidy-model').value = event.config.tidyModel
			$<HTMLSelectElement>('conversation-hours').value = String(event.config.conversationHours)
			$<HTMLTextAreaElement>('tidy-instruction').value = event.config.tidyInstruction
			$<HTMLInputElement>('dictation').checked = event.config.isDictationEnabled
			// Two pickers, one setting: Dictation has one and Shortcuts lists it alongside the others.
			for (const id of ['dictation-key', 'dictation-key-2']) {
				const key = $<HTMLSelectElement>(id)
				key.textContent = ''
				for (const available of event.dictationKeys) {
					const option = element({ tag: 'option', text: available.title })
					option.value = available.id
					key.append(option)
				}
				key.value = event.config.dictationKey
			}
			$<HTMLInputElement>('dictation-hold').value = String(event.config.dictationMinimumHoldMs)
			$('dictation-hold-value').textContent = `${event.config.dictationMinimumHoldMs}ms`
			$<HTMLSelectElement>('dictation-delivery').value = event.config.dictationDelivery
			$<HTMLInputElement>('speech').checked = event.config.isSpeechEnabled
			$<HTMLInputElement>('rate').value = String(event.config.speechRate)
			$('rate-value').textContent = `${event.config.speechRate.toFixed(2)}×`
			$<HTMLSelectElement>('voice-engine').value = event.config.voiceEngine
			$<HTMLSelectElement>('vox-voice').value = event.config.voxVoice
			showEngine({ engine: event.config.voiceEngine })
			voxPath = event.vox.path
			drawVoxNote()
			fillVoices()
			void fillMicrophones()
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
		case 'context': {
			const list = $('context')
			list.textContent = ''
			$('context-total').textContent =
				short({ n: event.totalTokens }) + ' of ' + short({ n: event.maxTokens }) + ' in the window'
			$('context-detail').textContent =
				'On ' + event.model + '. Every ask re-sends all of it; a reply adds to it.'
			// Deferred rows are named as such because they are not in the window: a tool whose schema is
			// only a name until it is used costs almost nothing, which is the one thing worth knowing.
			contextGroup({
				title: 'By category',
				rows: event.categories.map((one) => ({
					name: one.kind === 'deferred' ? one.name + ' (not in the window)' : one.name,
					tokens: one.tokens,
				})),
			})
			contextGroup({
				title: 'Connectors',
				rows: event.servers.map((one) => ({
					name: one.name + ' · ' + one.tools + ' tools',
					tokens: one.tokens,
				})),
				note: 'Switch one off under Assistant → MCP',
			})
			contextGroup({ title: 'Skills', rows: event.skills })
			contextGroup({
				title: 'Memory',
				rows: event.memory.map((one) => ({
					name: one.path.split(/[\/]/).pop() ?? one.path,
					tokens: one.tokens,
				})),
			})
			contextGroup({ title: 'System prompt', rows: event.sections })
			if (list.textContent === '') list.append(emptyNote({ text: 'Claude Code reported nothing to break down' }))
			break
		}
		case 'spend':
			spendLines = event.lines
			drawTotals({ id: 'today', label: 'Today', sum: event.today })
			drawTotals({ id: 'all', label: 'All time', sum: event.all })
			drawSpend()
			break
		case 'captures':
			captures = event.items
			armedCapture = null
			drawCaptures()
			break
		case 'prompts':
			drawPrompts({ event })
			break
		case 'skills':
			skills = event.skills
			drawSkills()
			break
		case 'mcp':
			mcp = event
			armedServer = null
			drawMcp()
			break
		case 'commands':
			commands = { items: event.items, error: event.error }
			// A save that took closes the form; one that did not leaves it up, with what you typed in it.
			if (isSavingCommand) {
				isSavingCommand = false
				if (event.error == null) editing = null
			}
			drawCommands()
			break
		case 'health':
			drawHealth({ event })
			break
		case 'sample':
			playSample({ pcm: event.pcm, sampleRate: event.sampleRate })
			break
		case 'sampleEnd':
			$<HTMLButtonElement>('test-voice').disabled = false
			// The note is where the pane says things about vox, so a sample that could not be made says it there.
			if (event.error != null) $('vox-note').textContent = event.error
			break
		case 'saved':
			$('saved').classList.add('is-shown')
			setTimeout(() => $('saved').classList.remove('is-shown'), 1_400)
			break
		default:
			break
	}
})

// The shortcut recorder ──────────────────────────────────────────────────────

/**
 * Keys that are not a letter or a digit, by `KeyboardEvent.code`, in the spelling Electron's
 * accelerators use. Taken from the physical code rather than `key`, so a shortcut survives a keyboard
 * layout change and Shift does not turn 3 into #.
 */
const KEY_NAMES: Record<string, string> = {
	Space: 'Space',
	Tab: 'Tab',
	Enter: 'Return',
	Backspace: 'Backspace',
	Delete: 'Delete',
	Insert: 'Insert',
	Home: 'Home',
	End: 'End',
	PageUp: 'PageUp',
	PageDown: 'PageDown',
	ArrowUp: 'Up',
	ArrowDown: 'Down',
	ArrowLeft: 'Left',
	ArrowRight: 'Right',
	Comma: ',',
	Period: '.',
	Slash: '/',
	Backslash: '\\',
	Backquote: '`',
	Minus: '-',
	Equal: '=',
	BracketLeft: '[',
	BracketRight: ']',
	Semicolon: ';',
	Quote: "'",
}

/** What a `Mouse+…` shortcut is called, matching MOUSE_INPUTS in the host's mouse-watcher. */
const MOUSE_TITLES: Record<string, string> = {
	tiltleft: 'Tilt wheel left',
	tiltright: 'Tilt wheel right',
	middle: 'Wheel click',
	back: 'Thumb button back',
	forward: 'Thumb button forward',
}

function mouseTitle({ shortcut }: { shortcut: string }): string | null {
	if (!shortcut.toLowerCase().startsWith('mouse+')) return null
	return MOUSE_TITLES[shortcut.slice('mouse+'.length).toLowerCase()] ?? null
}

/** The key the user pressed, or null when it was only a modifier (or nothing Electron can name). */
function keyName({ code }: { code: string }): string | null {
	if (/^Key[A-Z]$/.test(code)) return code.slice(3)
	if (/^Digit[0-9]$/.test(code)) return code.slice(5)
	if (/^Numpad[0-9]$/.test(code)) return `num${code.slice(6)}`
	if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
	return KEY_NAMES[code] ?? null
}

/** Electron writes modifiers in this order, and so does the Mac app's recorder. */
function modifiers({ event }: { event: KeyboardEvent }): string[] {
	return [
		...(event.ctrlKey ? ['Control'] : []),
		...(event.altKey ? ['Alt'] : []),
		...(event.shiftKey ? ['Shift'] : []),
		...(event.metaKey ? ['Super'] : []),
	]
}

/** Keycaps into a node: `Control+Alt+J` reads as Ctrl, Alt, J; a mouse shortcut reads as its name. */
function drawCaps({ node, accelerator }: { node: HTMLElement; accelerator: string }) {
	node.textContent = ''
	const mouse = mouseTitle({ shortcut: accelerator })
	if (mouse != null) {
		node.append(element({ tag: 'kbd', text: mouse }))
		return
	}
	for (const part of accelerator.split('+')) {
		node.append(element({ tag: 'kbd', text: part.replace('Control', 'Ctrl').replace('Super', 'Win') }))
	}
}

/** Shortcuts the host could not register, so the list can say which one is taken. */
let refused: string[] = []

/** The Talk shortcut, wherever it is shown outside its own row: the Listening pane, and the bar's keys. */
function drawTalkKeys({ accelerator }: { accelerator: string }) {
	for (const node of ['talk-keys', 'talk-keys-2']) drawCaps({ node: $(node), accelerator })
}

/** Which shortcut in the list is being recorded, or null when none is. */
let recordingAt: number | null = null

function hotkeys(): string[] {
	return current?.hotkeys ?? []
}

function drawHotkeys() {
	const list = $('hotkeys')
	list.textContent = ''
	hotkeys().forEach((shortcut, index) => {
		const line = element({ tag: 'div', className: 'line' })
		const button = element({ tag: 'button', className: 'btn recorder' })
		button.classList.toggle('is-recording', recordingAt === index)
		if (recordingAt === index) button.textContent = 'Press keys, or use the mouse\u2026'
		else drawCaps({ node: button, accelerator: shortcut })
		button.addEventListener('click', () => (recordingAt === index ? stopRecording() : startRecording({ index })))
		line.append(button)
		// The last one cannot go: with no shortcut at all there would be no way back to the bar.
		if (hotkeys().length > 1) {
			const remove = element({ tag: 'button', className: 'icon' })
			remove.title = 'Remove this shortcut'
			remove.append(icon({ name: 'trash' }))
			remove.addEventListener('click', () => {
				stopRecording()
				saveHotkeys({ next: hotkeys().filter((_, at) => at !== index) })
			})
			line.append(remove)
		}
		list.append(line)
		if (refused.includes(shortcut)) {
			list.append(element({ tag: 'div', className: 'refused', text: 'Another app has claimed this one' }))
		}
	})
	const add = element({ tag: 'button', className: 'btn', text: 'Add another' })
	add.addEventListener('click', () => {
		// A blank entry would be a shortcut that does nothing, so the new one starts recording at once.
		saveHotkeys({ next: [...hotkeys(), PLACEHOLDER] })
		startRecording({ index: hotkeys().length - 1 })
	})
	list.append(add)
}

/** What a shortcut shows while it has never been recorded. It is never registered. */
const PLACEHOLDER = 'Unset'

function saveHotkeys({ next }: { next: string[] }) {
	if (current != null) current.hotkeys = next
	save({ change: { hotkeys: next } })
	drawHotkeys()
	drawTalkKeys({ accelerator: next[0] ?? '' })
}

function startRecording({ index }: { index: number }) {
	recordingAt = index
	// Electron answers the shortcut before the window does, and the mouse watcher would open the bar on a
	// tilt, so both are held back until this is over.
	send({ input: { type: 'recording', isOn: true } })
	drawHotkeys()
}

function stopRecording() {
	if (recordingAt == null) return
	// A shortcut that was added but never recorded would sit in the list doing nothing.
	const next = hotkeys().filter((shortcut, at) => !(at === recordingAt && shortcut === PLACEHOLDER))
	recordingAt = null
	send({ input: { type: 'recording', isOn: false } })
	if (next.length !== hotkeys().length) saveHotkeys({ next })
	else drawHotkeys()
}

function record({ shortcut }: { shortcut: string }) {
	const index = recordingAt
	if (index == null) return
	recordingAt = null
	send({ input: { type: 'recording', isOn: false } })
	saveHotkeys({ next: hotkeys().map((old, at) => (at === index ? shortcut : old)) })
}

/** Shows what is held so far, or why a key was refused, without ending the recording. */
function sayWhileRecording({ text }: { text: string }) {
	const button = $('hotkeys').querySelectorAll('button.recorder')[recordingAt ?? 0]
	if (button != null) button.textContent = text
}

window.addEventListener(
	'keydown',
	(event) => {
		if (recordingAt == null) return
		event.preventDefault()
		event.stopPropagation()
		const held = modifiers({ event })
		// Esc on its own means "leave it as it was".
		if (event.code === 'Escape' && held.length === 0) return stopRecording()
		const key = keyName({ code: event.code })
		if (key == null) {
			// Only modifiers so far: show them building up, and wait for the key that finishes it.
			return sayWhileRecording({
				text:
					held.length === 0
						? 'Press keys, or use the mouse…'
						: `${held.join('+').replace('Control', 'Ctrl')}+…`,
			})
		}
		// A function key is a shortcut on its own; anything else would swallow a letter everywhere.
		if (held.length === 0 && !/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) {
			return sayWhileRecording({ text: 'Add Ctrl, Alt or Shift' })
		}
		record({ shortcut: [...held, key].join('+') })
	},
	true,
)

// The mouse, recorded the same way. Left and right are deliberately not offered: binding them would
// make every ordinary click open the voice bar.
window.addEventListener(
	'mousedown',
	(event) => {
		if (recordingAt == null) return
		const input = { 1: 'Middle', 3: 'Back', 4: 'Forward' }[event.button]
		if (input == null) return
		event.preventDefault()
		event.stopPropagation()
		record({ shortcut: `Mouse+${input}` })
	},
	true,
)

window.addEventListener(
	'wheel',
	(event) => {
		if (recordingAt == null) return
		// Only sideways: a vertical scroll is far too easy to trigger by accident to be a shortcut.
		if (event.deltaX === 0) return sayWhileRecording({ text: 'Tilt the wheel sideways, not up and down' })
		event.preventDefault()
		event.stopPropagation()
		record({ shortcut: `Mouse+${event.deltaX < 0 ? 'TiltLeft' : 'TiltRight'}` })
	},
	{ capture: true, passive: false },
)

// Controls ────────────────────────────────────────────────────────────────────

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
$<HTMLInputElement>('ticks').addEventListener('change', (e) =>
	save({ change: { isTickEnabled: (e.target as HTMLInputElement).checked } }),
)
$<HTMLInputElement>('tidy').addEventListener('change', (e) =>
	save({ change: { isTidyEnabled: (e.target as HTMLInputElement).checked } }),
)
$<HTMLTextAreaElement>('tidy-instruction').addEventListener('change', (e) =>
	save({ change: { tidyInstruction: (e.target as HTMLTextAreaElement).value } }),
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
$<HTMLSelectElement>('voice-engine').addEventListener('change', (e) => {
	const engine = (e.target as HTMLSelectElement).value as Config['voiceEngine']
	// Switching engines mid-sample would leave the other one's audio playing under the new rows.
	stopSample()
	showEngine({ engine })
	drawVoxNote()
	save({ change: { voiceEngine: engine } })
})
$<HTMLSelectElement>('vox-voice').addEventListener('change', (e) => {
	stopSample()
	save({ change: { voxVoice: (e.target as HTMLSelectElement).value as Config['voxVoice'] } })
})

// Sliders write their number as they move and only save when let go.
const hold = $<HTMLInputElement>('dictation-hold')
hold.addEventListener('input', () => ($('dictation-hold-value').textContent = `${hold.value}ms`))
hold.addEventListener('change', () => save({ change: { dictationMinimumHoldMs: Number(hold.value) } }))

const rate = $<HTMLInputElement>('rate')
rate.addEventListener('input', () => ($('rate-value').textContent = `${Number(rate.value).toFixed(2)}×`))
rate.addEventListener('change', () => save({ change: { speechRate: Number(rate.value) } }))

$<HTMLInputElement>('memory-search').addEventListener('input', () => drawMemories())

// Play Sample previews the engine that is chosen. A button that always played the Windows voice would
// be worse than none: it would tell you vox sounds like SAPI.
$<HTMLButtonElement>('test-voice').addEventListener('click', () => {
	const text = $<HTMLInputElement>('sample').value
	stopSample()
	if ($<HTMLSelectElement>('voice-engine').value === 'vox') {
		// The host answers with audio, or with a reason for the note; either frees the button again.
		$<HTMLButtonElement>('test-voice').disabled = true
		drawVoxNote()
		send({ input: { type: 'testVoice', text } })
		return
	}
	const utterance = new SpeechSynthesisUtterance(text)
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

// History ─────────────────────────────────────────────────────────────────────

// What it costs ─────────────────────────────
//
// The point of this pane is not the dollars, which on a subscription are notional. It is proportion: a
// sentence worth 120 tokens that cost 49,000 to tidy is a thing you can only act on once you have seen it.

type SpendShown = {
	at: string
	kind: string
	model: string
	inputTokens: number
	cacheWriteTokens: number
	cacheReadTokens: number
	outputTokens: number
	usd: number | null
	ms: number
	textChars: number
	isLean?: boolean
}

type SpendTotalsShown = {
	calls: number
	inputTokens: number
	outputTokens: number
	usd: number
	byKind: Record<string, { calls: number; inputTokens: number; usd: number }>
}

const SPEND_NAMES: Record<string, string> = {
	tidy: 'Tidy-up',
	ask: 'Ask Claude',
	task: 'Task',
	compact: 'Compaction',
	memory: 'Memory',
}

/** Thousands are what this pane is made of, and 49403 is harder to read than 49.4k. */
function short({ n }: { n: number }): string {
	if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
	if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k'
	return String(n)
}

/** Below a tenth of a cent a rounded figure reads as zero, which is not the same as free. */
function money({ usd }: { usd: number }): string {
	if (usd === 0) return '$0'
	return usd < 0.01 ? '$' + usd.toFixed(4) : '$' + usd.toFixed(2)
}

function drawTotals({ id, label, sum }: { id: string; label: string; sum: SpendTotalsShown }) {
	const head = $('spend-' + id)
	const detail = $('spend-' + id + '-detail')
	if (sum.calls === 0) {
		head.textContent = label === 'Today' ? 'Nothing spent today' : 'Nothing spent yet'
		detail.textContent = 'No model call has been made'
		return
	}
	head.textContent = label + ' \u00b7 ' + money({ usd: sum.usd })
	const kinds = Object.entries(sum.byKind)
		.map(([kind, one]) => (SPEND_NAMES[kind] ?? kind) + ' ' + one.calls)
		.join(' \u00b7 ')
	const calls = sum.calls + ' call' + (sum.calls === 1 ? '' : 's')
	detail.textContent =
		calls +
		' \u00b7 ' +
		short({ n: sum.inputTokens }) +
		' in \u00b7 ' +
		short({ n: sum.outputTokens }) +
		' out' +
		(kinds === '' ? '' : ' \u00b7 ' + kinds)
}

let spendLines: SpendShown[] = []

function drawSpend() {
	const n = spendLines.length
	$('spend-count').textContent = n === 0 ? 'Calls' : n + (n === 1 ? ' call' : ' calls')
	const list = $('spend')
	list.textContent = ''
	if (spendLines.length === 0) {
		list.append(emptyNote({ text: 'Nothing has reached a model yet' }))
		return
	}
	for (const line of spendLines) {
		const input = line.inputTokens + line.cacheWriteTokens + line.cacheReadTokens
		const item = element({ tag: 'div', className: 'item' })
		const body = element({ tag: 'div', className: 'body' })
		const headline =
			short({ n: input }) +
			' in \u00b7 ' +
			short({ n: line.outputTokens }) +
			' out' +
			(line.usd == null ? '' : ' \u00b7 ' + money({ usd: line.usd }))
		body.append(element({ tag: 'b', text: headline }))
		const meta = element({ tag: 'div', className: 'meta' })
		meta.append(element({ tag: 'span', className: 'tag', text: SPEND_NAMES[line.kind] ?? line.kind }))
		meta.append(element({ tag: 'span', text: line.model }))
		// The ratio is the whole argument of this pane, so it goes on every row rather than in a summary.
		if (line.textChars > 0) {
			meta.append(element({ tag: 'span', text: line.textChars + ' characters sent' }))
		}
		if (line.isLean === true) meta.append(element({ tag: 'span', text: 'lean' }))
		meta.append(element({ tag: 'span', text: (line.ms / 1000).toFixed(1) + 's' }))
		meta.append(element({ tag: 'span', text: when({ at: line.at }) }))
		body.append(meta)
		item.append(body)
		list.append(item)
	}
}

$<HTMLButtonElement>('refresh-spend').addEventListener('click', () => send({ input: { type: 'spend' } }))
$<HTMLButtonElement>('open-spend').addEventListener('click', () => send({ input: { type: 'open', what: 'spend' } }))
$<HTMLButtonElement>('clear-spend').addEventListener('click', () => send({ input: { type: 'clearSpend' } }))
$<HTMLInputElement>('tidy-lean').addEventListener('change', (e) =>
	save({ change: { isTidyLeanPrompt: (e.target as HTMLInputElement).checked } }),
)
$<HTMLSelectElement>('conversation-hours').addEventListener('change', (e) =>
	save({ change: { conversationHours: Number((e.target as HTMLSelectElement).value) } }),
)
$<HTMLSelectElement>('tidy-model').addEventListener('change', (e) =>
	save({ change: { tidyModel: (e.target as HTMLSelectElement).value as Config['tidyModel'] } }),
)

// Where it goes ─────────────────────────────────────────────────────────────
//
// The ledger says what a turn cost. This says what the turn was carrying, which is the only version of
// the question anybody can act on: every row here is a thing that can be switched off somewhere else.

type ContextRowShown = { name: string; tokens: number }

function contextGroup({ title, rows, note }: { title: string; rows: ContextRowShown[]; note?: string }) {
	const list = $('context')
	if (rows.length === 0) return
	const head = element({ tag: 'div', className: 'item' })
	const headBody = element({ tag: 'div', className: 'body' })
	headBody.append(element({ tag: 'b', text: title }))
	if (note != null) {
		const meta = element({ tag: 'div', className: 'meta' })
		meta.append(element({ tag: 'span', text: note }))
		headBody.append(meta)
	}
	head.append(headBody)
	list.append(head)
	for (const row of rows) {
		const item = element({ tag: 'div', className: 'item' })
		const body = element({ tag: 'div', className: 'body' })
		body.append(element({ tag: 'b', text: short({ n: row.tokens }) + ' · ' + row.name }))
		item.append(body)
		list.append(item)
	}
}

$<HTMLButtonElement>('refresh-context').addEventListener('click', () => {
	$('context-total').textContent = 'Measuring…'
	send({ input: { type: 'context' } })
})

$<HTMLInputElement>('history-search').addEventListener('input', () => drawCaptures())
$<HTMLButtonElement>('refresh-history').addEventListener('click', () => send({ input: { type: 'captures' } }))
$<HTMLButtonElement>('open-captures').addEventListener('click', () =>
	send({ input: { type: 'open', what: 'captures' } }),
)
for (const button of document.querySelectorAll<HTMLButtonElement>('#history-filters button')) {
	button.addEventListener('click', () => {
		historyFilter = button.dataset['filter'] ?? 'all'
		for (const other of document.querySelectorAll<HTMLButtonElement>('#history-filters button')) {
			other.setAttribute('aria-pressed', String(other === button))
		}
		drawCaptures()
	})
}

/** Clearing throws away the only copy of everything said, so it asks twice. */
let isClearArmed = false
const clearHistory = $<HTMLButtonElement>('clear-history')
clearHistory.addEventListener('click', () => {
	if (isClearArmed) {
		isClearArmed = false
		clearHistory.textContent = 'Clear'
		send({ input: { type: 'clearCaptures' } })
		return
	}
	isClearArmed = true
	clearHistory.textContent = 'Clear everything?'
	setTimeout(() => {
		if (!isClearArmed) return
		isClearArmed = false
		clearHistory.textContent = 'Clear'
	}, 3_000)
})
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

// Instructions, MCP and skills ───────────────────────────────────────────────

const promptField = $<HTMLTextAreaElement>('prompt')
promptField.addEventListener('input', drawPromptState)
$<HTMLButtonElement>('prompt-reset').addEventListener('click', () => {
	promptField.value = prompts?.defaultText ?? ''
	drawPromptState()
})
$<HTMLButtonElement>('prompt-discard').addEventListener('click', () => {
	promptField.value = appliedPrompt()
	drawPromptState()
})
$<HTMLButtonElement>('prompt-apply').addEventListener('click', () =>
	send({ input: { type: 'applyPrompt', text: promptField.value } }),
)

$<HTMLButtonElement>('refresh-commands').addEventListener('click', () => send({ input: { type: 'commands' } }))
$<HTMLButtonElement>('add-word').addEventListener('click', () => {
	editingWord = { at: null, draft: { word: '', heard: [] } }
	drawDictionary()
})
$<HTMLButtonElement>('add-command').addEventListener('click', () => {
	armedCommand = null
	editing = { was: null, draft: blankCommand() }
	drawCommands()
})
for (const name of ACTION_BUTTONS) {
	$<HTMLInputElement>(`action-${name}`).addEventListener('change', () =>
		save({
			change: { actionButtons: ACTION_BUTTONS.filter((one) => $<HTMLInputElement>(`action-${one}`).checked) },
		}),
	)
}
$<HTMLInputElement>('task-endpoint').addEventListener('change', (e) => {
	const written = (e.target as HTMLInputElement).value.trim()
	save({ change: { taskEndpoint: written === '' ? null : written } })
})
$<HTMLInputElement>('task-token').addEventListener('change', (e) => {
	const written = (e.target as HTMLInputElement).value.trim()
	save({ change: { taskToken: written === '' ? null : written } })
})
$<HTMLTextAreaElement>('memory-instruction').addEventListener('change', (e) =>
	save({ change: { memoryInstruction: (e.target as HTMLTextAreaElement).value } }),
)
$<HTMLButtonElement>('open-commands-file').addEventListener('click', () =>
	send({ input: { type: 'open', what: 'commands' } }),
)
$<HTMLButtonElement>('refresh-mcp').addEventListener('click', () => send({ input: { type: 'mcp' } }))
$<HTMLButtonElement>('open-mcp-file').addEventListener('click', () => send({ input: { type: 'open', what: 'mcp' } }))
$<HTMLButtonElement>('mcp-add').addEventListener('click', () => $('mcp-paste').classList.add('is-shown'))
$<HTMLButtonElement>('mcp-cancel').addEventListener('click', () => {
	$('mcp-paste').classList.remove('is-shown')
	$<HTMLTextAreaElement>('mcp-json').value = ''
})
$<HTMLButtonElement>('mcp-save').addEventListener('click', () => {
	const field = $<HTMLTextAreaElement>('mcp-json')
	if (field.value.trim() === '') return
	send({ input: { type: 'mcpAdd', json: field.value } })
	field.value = ''
	$('mcp-paste').classList.remove('is-shown')
})

$<HTMLButtonElement>('refresh-health').addEventListener('click', () => send({ input: { type: 'health' } }))

// The Shortcuts pane shows the dictation key too, so both pickers answer to the same change.
$<HTMLSelectElement>('dictation-key-2').addEventListener('change', (e) =>
	save({ change: { dictationKey: (e.target as HTMLSelectElement).value } }),
)

speechSynthesis.addEventListener('voiceschanged', fillVoices)
setInterval(() => {
	drawUpdated()
	drawChecked()
}, CLOCK_MS)
setInterval(() => send({ input: { type: 'plan' } }), USAGE_REFRESH_MS)
send({ input: { type: 'ready' } })
// The Assistant pane is the one that opens, so everything on it is asked for at once.
for (const type of ['plan', 'prompts', 'skills', 'mcp', 'health', 'commands'] as const) send({ input: { type } })
