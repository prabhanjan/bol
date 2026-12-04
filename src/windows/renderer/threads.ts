/// <reference lib="dom" />
// The threads window: every conversation Bol has had, and what was actually said in the one you pick.
// History (Settings) is what you said and where it went; this is the other half -- the replies.
//
// It reads and nothing else. Everything on screen comes from files the brain already writes for its own
// resume (see main/threads.ts), so nothing here can change a conversation; the two buttons that do
// something -- continue it, delete it -- go through the brain's own protocol.
//
// A turn is one thing asked and everything that followed it. The steps fold into one row above the reply,
// because the question and the answer are what a conversation is read for and fourteen tool calls between
// them are not -- but they are one click away, which is the whole point of the window.

import type { ThreadItem, ThreadList } from '../main/threads'
import type { ThreadsEvent, ThreadsInput } from '../main/ipc'
import type { Step, Transcript, Turn } from '../main/transcript'
import { turnsOf } from '../main/transcript'

declare global {
	interface Window {
		bolThreads: {
			onEvent: (handler: (event: ThreadsEvent) => void) => void
			send: (input: ThreadsInput) => void
		}
	}
}

const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!

/** How often the list is read again, so a conversation that is happening now grows on screen. */
const REFRESH_MS = 2_500
/** Written to this recently and Bol is probably still working in it. */
const LIVE_MS = 8_000
/** Near enough the bottom that a growing conversation should stay pinned there. */
const PINNED_PX = 60
/** How long typing has to pause before the conversations themselves are read. */
const SEARCH_MS = 220

let list: ThreadList = { items: [], currentId: null, missing: 0 }
let selectedId: string | null = null
let transcript: Transcript | null = null
/** The `lastAt` of the thread the transcript on screen was read from, so it is only read again when it changes. */
let readAt: string | null = null
/** The thread is listed and its transcript is not there: the index outlives Claude Code's own cleanup. */
let isGone = false
let home = ''
/** Which work rows are open, by turn, kept across the redraws a live conversation causes. */
const opened = new Set<string>()
/** The thread whose Forget button is armed: a second click deletes it. */
let armed: string | null = null
/** The words the conversations were last read for, and which of them had those words in them. */
let searchedFor = ''
let found = new Set<string>()
/** The search waiting for typing to pause, and what the list looked like when one was last asked for. */
let pending: number | null = null
let listPrint = ''

function send({ input }: { input: ThreadsInput }) {
	window.bolThreads.send(input)
}

function icon({ name, className }: { name: string; className?: string }): SVGSVGElement {
	const ns = 'http://www.w3.org/2000/svg'
	const svg = document.createElementNS(ns, 'svg')
	const use = document.createElementNS(ns, 'use')
	use.setAttribute('href', `#i-${name}`)
	if (className != null) svg.setAttribute('class', className)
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

function when({ at }: { at: string }): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	const minutes = Math.round((Date.now() - date.getTime()) / 60_000)
	if (minutes < 1) return 'now'
	if (minutes < 60) return `${minutes}m`
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h`
	return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** A conversation runs all day across topics, so it is named for the day it started, as on the Mac. */
function day({ at }: { at: string }): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return 'Conversation'
	const today = new Date()
	const isToday = date.toDateString() === today.toDateString()
	const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1_000)
	if (isToday) return 'Today'
	if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
	const isThisYear = date.getFullYear() === today.getFullYear()
	return date.toLocaleDateString(undefined, {
		weekday: isThisYear ? 'short' : undefined,
		day: 'numeric',
		month: 'short',
		year: isThisYear ? undefined : 'numeric',
	})
}

function fullWhen({ at }: { at: string }): string {
	const date = new Date(at)
	return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function titleOf({ item }: { item: ThreadItem }): string {
	return item.name ?? day({ at: item.startedAt })
}

function elapsed({ ms }: { ms: number }): string {
	if (ms < 1_000) return 'a moment'
	if (ms < 60_000) return `${Math.round(ms / 1_000)}s`
	return `${Math.round(ms / 60_000)}m`
}

function isLive({ item }: { item: ThreadItem }): boolean {
	return Date.now() - new Date(item.lastAt).getTime() < LIVE_MS
}

// The list ────────────────────────────────────────────────────────────────────

/** Conversations newest first, each followed by the tasks it started. A task with no thread stands alone. */
function ordered(): ThreadItem[] {
	const tasks = list.items.filter((item) => item.name != null)
	const threads = list.items.filter((item) => item.name == null)
	const known = new Set(threads.map((thread) => thread.id))
	const rows: ThreadItem[] = []
	for (const thread of threads) {
		rows.push(thread)
		for (const task of tasks) if (task.threadId === thread.id) rows.push(task)
	}
	for (const task of tasks) if (task.threadId == null || !known.has(task.threadId)) rows.push(task)
	return rows
}

function queryNow(): string {
	return $<HTMLInputElement>('search').value.trim().toLowerCase()
}

/**
 * A row matches on its title and first words at once, and on everything said in it as soon as the
 * conversations have been read -- which is a moment later, because that means reading them all.
 *
 * The last answer stands while a longer query is being read: more letters can only match fewer
 * conversations, so the rows that are going disappear slightly late. Deleting letters widens it instead,
 * and there the old answer is no help, so it is dropped until the new one arrives.
 */
function matches({ item, query }: { item: ThreadItem; query: string }): boolean {
	if (query === '') return true
	if (`${titleOf({ item })} ${item.firstWords}`.toLowerCase().includes(query)) return true
	return searchedFor !== '' && query.startsWith(searchedFor) && found.has(item.id)
}

/** Reading the conversations, with nothing to say about them yet. */
function isSearching({ query }: { query: string }): boolean {
	return query !== '' && searchedFor !== query
}

/** Ask for the search once typing pauses: a keystroke each would read every transcript each. */
function searchLater() {
	if (pending != null) clearTimeout(pending)
	pending = window.setTimeout(() => {
		pending = null
		const query = queryNow()
		if (query === '') {
			searchedFor = ''
			found = new Set()
			return
		}
		// The ids go with it, so the search covers the rows on screen and not every transcript on the PC.
		send({ input: { type: 'search', query, ids: list.items.map((item) => item.id) } })
	}, SEARCH_MS)
}

function drawList() {
	const query = queryNow()
	const rows = ordered().filter((item) => matches({ item, query }))
	const waiting = isSearching({ query })
	$('count').textContent =
		list.items.length === 0
			? ''
			: query === ''
				? `${list.items.length}`
				: waiting
					? 'searching…'
					: `${rows.length} of ${list.items.length}`
	const node = $('list')
	node.textContent = ''
	if (rows.length === 0) {
		node.append(
			element({
				tag: 'div',
				className: 'empty',
				text:
					list.items.length === 0
						? 'No conversations yet'
						: waiting
							? 'Looking through what was said…'
							: 'Nothing here matches that',
			}),
		)
		return
	}
	for (const item of rows) {
		const row = element({ tag: 'button', className: item.name == null ? 'thread' : 'thread task' })
		row.setAttribute('aria-current', String(item.id === selectedId))
		const kind = item.name == null ? 'Conversation' : 'Background task'
		row.title = `${titleOf({ item })}\n${kind} · ${fullWhen({ at: item.lastAt })}`
		const head = element({ tag: 'div', className: 'head' })
		head.append(icon({ name: item.name == null ? 'chat' : 'stack' }), element({ tag: 'b', text: titleOf({ item }) }))
		// The Talk shortcut continues this one, which is worth knowing before pressing it.
		if (item.isCurrent) head.append(icon({ name: 'mic' }))
		head.append(
			isLive({ item })
				? element({ tag: 'span', className: 'now' })
				: element({ tag: 'span', className: 'ago', text: when({ at: item.lastAt }) }),
		)
		row.append(head)
		if (item.firstWords !== '') row.append(element({ tag: 'span', className: 'words', text: item.firstWords }))
		row.addEventListener('click', () => select({ id: item.id }))
		node.append(row)
	}
}

/**
 * Which one to show when the window opens: the newest conversation, not whatever file was written to
 * last. A task that is still running writes after the conversation that started it, so by activity alone
 * the window would open on somebody's background job rather than on what was said this morning.
 */
function opening(): string | null {
	return list.items.find((item) => item.name == null)?.id ?? list.items[0]?.id ?? null
}

function select({ id }: { id: string }) {
	if (selectedId === id) return
	selectedId = id
	transcript = null
	readAt = null
	isGone = false
	armed = null
	opened.clear()
	drawList()
	drawThread()
	send({ input: { type: 'thread', id } })
}

// The conversation ────────────────────────────────────────────────────────────

function copyButton({ text, title }: { text: string; title: string }): HTMLButtonElement {
	const copy = element({ tag: 'button', className: 'icon' })
	copy.title = title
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

/** The conversation as plain text, for taking somewhere else: what was asked, what came back. */
function asText({ turns }: { turns: Turn[] }): string {
	return turns
		.map((turn) => {
			const parts: string[] = []
			if (turn.prompt != null && turn.prompt.text !== '') parts.push(`You: ${turn.prompt.text}`)
			for (const said of turn.said) parts.push(`Bol: ${said}`)
			return parts.join('\n\n')
		})
		.filter((part) => part !== '')
		.join('\n\n')
}

function drawControls({ item, turns }: { item: ThreadItem | null; turns: Turn[] }) {
	const controls = $('controls')
	controls.textContent = ''
	if (item == null) return
	if (turns.length > 0) controls.append(copyButton({ text: asText({ turns }), title: 'Copy the conversation' }))

	// Only a conversation can be talked in; a task's session is the task's.
	if (item.name == null && !item.isCurrent) {
		const carry = element({ tag: 'button', className: 'icon' })
		carry.title = 'Talk in this conversation from now on'
		carry.append(icon({ name: 'enter' }))
		carry.addEventListener('click', () => send({ input: { type: 'continue', id: item.id } }))
		controls.append(carry)
	}

	const open = element({ tag: 'button', className: 'icon' })
	open.title = 'Open the transcript'
	open.append(icon({ name: 'doc' }))
	open.addEventListener('click', () => send({ input: { type: 'openFile', id: item.id } }))
	controls.append(open)

	const isArmed = armed === item.id
	const forget = element({ tag: 'button', className: isArmed ? 'icon armed' : 'icon' })
	forget.title = isArmed ? 'Click again to delete it' : 'Delete this conversation'
	forget.append(icon({ name: 'trash' }))
	forget.addEventListener('click', () => {
		if (armed === item.id) {
			armed = null
			send({ input: { type: 'forget', id: item.id } })
			return
		}
		armed = item.id
		drawThread()
		setTimeout(() => {
			if (armed !== item.id) return
			armed = null
			drawThread()
		}, 3_000)
	})
	controls.append(forget)
}

function stepRow({ step }: { step: Step }): HTMLElement {
	const row = element({ tag: 'div', className: 'step' })
	row.append(element({ tag: 'b', text: step.label }))
	const result = step.result
	if (result == null) {
		row.append(element({ tag: 'span', text: 'No answer: the turn ended first' }))
		return row
	}
	const images = result.images === 0 ? '' : `${result.images} ${result.images === 1 ? 'image' : 'images'}`
	const said = result.text === '' ? images : result.text
	if (said !== '') row.append(element({ tag: 'span', className: result.isError ? 'bad' : undefined, text: said }))
	return row
}

function workRow({ turn }: { turn: Turn }): HTMLElement {
	const work = element({ tag: 'div', className: 'work' })
	const isOpen = opened.has(turn.id)
	work.setAttribute('aria-expanded', String(isOpen))
	const button = element({ tag: 'button' })
	const count = `${turn.steps.length} ${turn.steps.length === 1 ? 'step' : 'steps'}`
	const took = turn.elapsedMs == null ? '' : ` · worked for ${elapsed({ ms: turn.elapsedMs })}`
	button.append(icon({ name: 'chevron', className: 'chevron' }), icon({ name: 'wrench' }))
	button.append(element({ tag: 'span', text: `${count}${took}` }))
	button.addEventListener('click', () => {
		if (opened.has(turn.id)) opened.delete(turn.id)
		else opened.add(turn.id)
		work.setAttribute('aria-expanded', String(opened.has(turn.id)))
	})
	work.append(button)
	const steps = element({ tag: 'div', className: 'steps' })
	for (const step of turn.steps) steps.append(stepRow({ step }))
	work.append(steps)
	return work
}

function taskRow({ mention }: { mention: Turn['tasks'][number] }): HTMLElement {
	const row = element({ tag: 'div', className: 'card-row' })
	row.append(icon({ name: 'stack' }))
	const body = element({ tag: 'div', className: 'body' })
	body.append(element({ tag: 'b', text: `${mention.isStart ? 'Started' : 'Messaged'} “${mention.name}”` }))
	if (mention.text !== '') body.append(element({ tag: 'span', text: mention.text }))
	if (mention.reply != null && mention.reply !== '') body.append(element({ tag: 'span', text: mention.reply }))
	row.append(body)
	return row
}

function turnNode({ turn }: { turn: Turn }): HTMLElement {
	const node = element({ tag: 'div', className: 'turn' })
	if (turn.prompt != null) {
		const ask = element({ tag: 'div', className: 'ask' })
		// A note is Bol's own, sent along with the request; it is not something the user said.
		for (const note of turn.prompt.notes) ask.append(element({ tag: 'i', className: 'note', text: note }))
		if (turn.prompt.text !== '') ask.append(document.createTextNode(turn.prompt.text))
		node.append(ask)
	}
	for (const marker of turn.markers) node.append(element({ tag: 'div', className: 'marker', text: marker }))
	if (turn.steps.length > 0) node.append(workRow({ turn }))
	for (const mention of turn.tasks) node.append(taskRow({ mention }))
	for (const said of turn.said) {
		node.append(element({ tag: 'div', className: turn.isError ? 'said bad' : 'said', text: said }))
	}
	if (turn.at != null) node.append(element({ tag: 'div', className: 'when', text: fullWhen({ at: turn.at }) }))
	return node
}

function drawThread() {
	const item = list.items.find((entry) => entry.id === selectedId) ?? null
	const turns = transcript == null ? [] : turnsOf({ transcript })
	$('title').textContent = item == null ? 'Threads' : titleOf({ item })
	const parts: string[] = []
	if (item != null) {
		parts.push(item.name == null ? 'Conversation' : 'Background task')
		if (transcript?.model != null) parts.push(transcript.model)
		if (transcript?.contextTokens != null) parts.push(`${Math.round(transcript.contextTokens / 1_000)}k in context`)
		parts.push(fullWhen({ at: item.lastAt }))
	}
	$('subtitle').textContent = parts.join(' · ')
	drawControls({ item, turns })

	const scroll = $('scroll')
	// A conversation that is happening now should stay at its newest words rather than jump up a redraw.
	const wasAtBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < PINNED_PX
	const was = scroll.scrollTop
	const node = $('turns')
	node.textContent = ''
	if (item == null) {
		node.append(element({ tag: 'div', className: 'empty', text: 'Pick a conversation on the left' }))
		return
	}
	if (transcript == null) {
		// Listed but unreadable: Bol knows the conversation happened and the file it was in has gone.
		const text = isGone ? 'This conversation’s transcript is no longer on this PC' : 'Reading it…'
		node.append(element({ tag: 'div', className: 'empty', text }))
		return
	}
	if (turns.length === 0) {
		node.append(element({ tag: 'div', className: 'empty', text: 'Nothing was said in this one' }))
		return
	}
	for (const turn of turns) node.append(turnNode({ turn }))
	scroll.scrollTop = wasAtBottom ? scroll.scrollHeight : was
}

// Wiring ──────────────────────────────────────────────────────────────────────

$<HTMLInputElement>('search').addEventListener('input', () => {
	drawList()
	searchLater()
})

window.bolThreads.onEvent((event) => {
	switch (event.type) {
		case 'threads': {
			list = event.list
			if (selectedId == null || !list.items.some((item) => item.id === selectedId)) {
				selectedId = opening()
				transcript = null
				readAt = null
				if (selectedId != null) send({ input: { type: 'thread', id: selectedId } })
			} else {
				// Read it again only when its file has moved on: a transcript is megabytes, the list is bytes.
				const selected = list.items.find((item) => item.id === selectedId)
				if (selected != null && selected.lastAt !== readAt) send({ input: { type: 'thread', id: selectedId } })
			}
			// A conversation that has moved on has different words in it, and a new one has not been read at
			// all -- but a list that is the same list is no reason to read every transcript again.
			const print = list.items.map((item) => `${item.id}:${item.lastAt}`).join()
			if (print !== listPrint) {
				listPrint = print
				if (queryNow() !== '') searchLater()
			}
			drawList()
			drawThread()
			break
		}
		case 'matches': {
			searchedFor = event.query
			found = new Set(event.ids)
			drawList()
			break
		}
		case 'thread': {
			if (event.id !== selectedId) break
			transcript = event.transcript
			isGone = event.transcript == null
			readAt = list.items.find((item) => item.id === selectedId)?.lastAt ?? null
			drawThread()
			break
		}
		case 'where': {
			home = event.home
			$('where').textContent = event.folder.startsWith(home) ? `~${event.folder.slice(home.length)}` : event.folder
			$('where').title = event.folder
			break
		}
	}
})

send({ input: { type: 'ready' } })
setInterval(() => send({ input: { type: 'threads' } }), REFRESH_MS)
