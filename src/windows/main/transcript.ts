// One conversation's transcript, reduced to what can be read back: what was asked, what Bol said, and
// what it did in between. The brain already keeps every one of these (src/typescript/thread-archive.ts
// mirrors each line Claude Code writes into ~/.bol/threads/<session id>.jsonl, and resumes from there),
// so the threads window invents no storage of its own -- it reads the brain's.
//
// Pure: a string in, a shape out. No fs, no Electron, no clock. Which is the same bargain router.ts
// made, and for the same reason: a parser over somebody else's file format is exactly the kind of thing
// that wants a test table rather than a microphone and a conversation.
//
// The Mac's reader is src/swift/threads/thread-transcript.swift and this follows it line for line, down
// to which entries are skipped. Claude Code writes a good deal that is not conversation -- hook output,
// queue bookkeeping, latches -- and anything unrecognised is dropped rather than guessed at.

/** What a tool call answered. Images are counted, not carried: a screenshot is megabytes of base64. */
export type StepResult = {
	text: string
	isError: boolean
	images: number
}

/** One thing Bol did: the tool, the one line that says what it was for, and what came back. */
export type Step = {
	id: string
	name: string
	/** The call as one phrase, the way a work log reads it: "Read hud.ts", "Searched for “TODO”". */
	label: string
	/** The input as one line -- the command, the file, the query -- for the row that opens. */
	summary: string
	result: StepResult | null
}

/** A task the thread started (`start_task`) or sent a follow-up to (`message_task`). */
export type TaskMention = {
	name: string
	/** The brief, or the message. */
	text: string
	isStart: boolean
	/** What the tool answered: "Started task…", or why it would not. */
	reply: string | null
}

/** What the user said, with the notes Bol sent along beside it rather than inside it. */
export type Prompt = {
	text: string
	/** Bracketed notes Bol prepends to a request ("[A background task finished…]"), as they read. */
	notes: string[]
}

export type TranscriptItem =
	| { kind: 'prompt'; id: string; at: string | null; prompt: Prompt }
	| { kind: 'reply'; id: string; at: string | null; text: string; isError: boolean }
	| { kind: 'step'; id: string; at: string | null; step: Step }
	| { kind: 'task'; id: string; at: string | null; mention: TaskMention }
	/**
	 * Claude Code compacted the conversation here, or carried a summary of it forward. `isSummary` tells
	 * the two apart: a summary is words from the conversation, the other is this parser saying what
	 * happened, and only the first is worth searching.
	 */
	| { kind: 'marker'; id: string; at: string | null; text: string; isSummary: boolean }

export type Transcript = {
	items: TranscriptItem[]
	model: string | null
	/** Tokens in the context window on the latest request: input, cache read and cache write together. */
	contextTokens: number | null
	lastAt: string | null
}

/**
 * A turn: one thing asked and everything that followed it, which is the unit a conversation is read in.
 * The steps fold into a single row above the reply, so a turn that ran fourteen tools is still one
 * question and one answer on screen with the work behind a chevron.
 */
export type Turn = {
	id: string
	/** Null for the work at the head of a resumed thread, whose request is in the conversation it came from. */
	prompt: Prompt | null
	at: string | null
	steps: Step[]
	tasks: TaskMention[]
	markers: string[]
	/**
	 * What Bol said, in order. Usually one thing; a long turn says something before its last tool as well.
	 * The interleaving with the steps is dropped on purpose -- a folded work row has nowhere to show it.
	 */
	said: string[]
	isError: boolean
	/** How long the turn took, in milliseconds, when both ends are stamped. */
	elapsedMs: number | null
}

type Entry = Record<string, unknown>

function text({ value }: { value: unknown }): string {
	return typeof value === 'string' ? value : ''
}

function blocks({ content }: { content: unknown }): Entry[] {
	if (!Array.isArray(content)) return []
	return content.filter((block): block is Entry => typeof block === 'object' && block != null)
}

function object({ value }: { value: unknown }): Entry | null {
	return typeof value === 'object' && value != null && !Array.isArray(value) ? (value as Entry) : null
}

/**
 * A tool's name as it is shown: `mcp__bol__screenshot` → "screenshot", `mcp__github__get_issue` →
 * "github · get_issue".
 */
export function displayName({ tool }: { tool: string }): string {
	const parts = tool.split('__')
	if (parts.length < 3 || parts[0] !== 'mcp') return tool
	const server = parts[1] ?? ''
	const name = parts.slice(2).join('__')
	return server === 'bol' ? name.replace(/_/g, ' ') : `${server} · ${name}`
}

function oneLine({ value }: { value: string }): string {
	const line = value.split('\n')[0]?.trim() ?? ''
	return line.length > 160 ? `${line.slice(0, 160)}…` : line
}

/**
 * Bol puts notes ahead of a request as their own bracketed paragraphs ("[A background task finished…]").
 * They are not what the user said, so they are split off and shown beside the request rather than in it.
 */
export function splitNotes({ said }: { said: string }): Prompt {
	const notes: string[] = []
	const rest: string[] = []
	for (const paragraph of said.split('\n\n')) {
		const trimmed = paragraph.trim()
		if (trimmed === '') continue
		if (rest.length === 0 && trimmed.startsWith('[') && trimmed.endsWith(']')) {
			notes.push(trimmed.slice(1, -1))
			continue
		}
		rest.push(trimmed)
	}
	return { text: rest.join('\n\n'), notes }
}

function summarize({ input, home }: { input: Entry; home: string }): string {
	const value = ({ key }: { key: string }): string | null => {
		const found = input[key]
		if (typeof found !== 'string' || found === '') return null
		return home === '' ? found : found.split(home).join('~')
	}
	const actions = input['actions']
	if (Array.isArray(actions)) {
		// computer_batch and the like: "left click → type “https://…” → screenshot".
		return oneLine({
			value: actions
				.map((entry) => {
					const action = object({ value: entry }) ?? {}
					const name = text({ value: action['action'] }).replace(/_/g, ' ') || '?'
					const typed = text({ value: action['text'] })
					return typed === '' ? name : `${name} “${oneLine({ value: typed })}”`
				})
				.join(' → '),
		})
	}
	// The arguments that say what a call was for, in the order they say it best.
	const preferred = ['description', 'file_path', 'path', 'query', 'url', 'pattern', 'command', 'text', 'app', 'prompt']
	for (const key of preferred) {
		const found = value({ key })
		if (found != null) return oneLine({ value: found })
	}
	for (const key of Object.keys(input).sort()) {
		const found = value({ key })
		if (found != null) return oneLine({ value: found })
	}
	return ''
}

/**
 * A step as one phrase, the way a work log reads: "Read hud.ts", "Ran the tests", "Searched for “TODO”".
 * A command uses the description it was given, because that is somebody's own words for what it is doing;
 * everything else falls back to the tool's name and its first interesting argument.
 */
export function stepLabel({ tool, input, home = '' }: { tool: string; input: Entry; home?: string }): string {
	const value = ({ key }: { key: string }): string | null => {
		const found = input[key]
		if (typeof found !== 'string' || found === '') return null
		return oneLine({ value: home === '' ? found : found.split(home).join('~') })
	}
	const file = ({ key }: { key: string }): string | null => value({ key })?.split(/[\\/]/).pop() ?? null
	switch (tool) {
		case 'Bash': {
			const command = value({ key: 'command' })
			return value({ key: 'description' }) ?? (command == null ? 'Ran a command' : `Ran ${command}`)
		}
		case 'Read':
			return file({ key: 'file_path' }) == null ? 'Read a file' : `Read ${file({ key: 'file_path' })}`
		case 'Edit':
		case 'MultiEdit':
		case 'NotebookEdit':
			return file({ key: 'file_path' }) == null ? 'Edited a file' : `Edited ${file({ key: 'file_path' })}`
		case 'Write':
			return file({ key: 'file_path' }) == null ? 'Wrote a file' : `Wrote ${file({ key: 'file_path' })}`
		case 'Grep':
			return value({ key: 'pattern' }) == null ? 'Searched files' : `Searched for “${value({ key: 'pattern' })}”`
		case 'Glob':
			return value({ key: 'pattern' }) == null ? 'Listed files' : `Listed ${value({ key: 'pattern' })}`
		case 'WebSearch':
			return value({ key: 'query' }) == null ? 'Searched the web' : `Searched the web for “${value({ key: 'query' })}”`
		case 'WebFetch': {
			const url = value({ key: 'url' })
			const host = url == null ? null : /^https?:\/\/([^/]+)/.exec(url)?.[1]
			return host == null ? 'Read a web page' : `Read ${host}`
		}
		case 'Agent':
		case 'Task':
			return value({ key: 'description' }) == null ? 'Ran an agent' : `Agent: ${value({ key: 'description' })}`
		case 'TodoWrite':
			return 'Updated the plan'
		case 'ToolSearch':
			return 'Looked up tools'
		default: {
			const shown = displayName({ tool })
			const summary = summarize({ input, home })
			return summary === '' ? shown.charAt(0).toUpperCase() + shown.slice(1) : `${shown} · ${summary}`
		}
	}
}

function stepResult({ block }: { block: Entry }): StepResult {
	const texts: string[] = []
	let images = 0
	const content = block['content']
	if (typeof content === 'string') texts.push(content)
	for (const part of blocks({ content })) {
		switch (part['type']) {
			case 'text':
				texts.push(text({ value: part['text'] }))
				break
			case 'image':
				images++
				break
			case 'tool_reference': {
				const name = text({ value: part['tool_name'] })
				if (name !== '') texts.push(`Loaded ${displayName({ tool: name })}`)
				break
			}
			default:
				break
		}
	}
	return { text: texts.join('\n').trim(), isError: block['is_error'] === true, images }
}

/**
 * One transcript file, as the window reads it. `home` is only used to shorten paths in the step rows, so
 * a label says `~\.bol\workspace` rather than somebody's whole home folder.
 */
export function parseTranscript({ text: file, home = '' }: { text: string; home?: string }): Transcript {
	const transcript: Transcript = { items: [], model: null, contextTokens: null, lastAt: null }
	/** Where each tool call landed in `items`, so its result can be put on it when it arrives. */
	const steps = new Map<string, number>()
	for (const line of file.split('\n')) {
		if (line.trim() === '') continue
		let entry: Entry
		try {
			const parsed: unknown = JSON.parse(line)
			const found = object({ value: parsed })
			if (found == null) continue
			entry = found
		} catch {
			continue // a line cut short by a crash, or something that is not JSON at all
		}
		if (entry['isSidechain'] === true) continue // a subagent's own conversation, not this one
		const id = text({ value: entry['uuid'] }) || `line-${transcript.items.length}`
		const at = text({ value: entry['timestamp'] }) || null
		if (at != null && (transcript.lastAt == null || at > transcript.lastAt)) transcript.lastAt = at
		const message = object({ value: entry['message'] })
		const isError = entry['isApiErrorMessage'] === true

		switch (entry['type']) {
			case 'system': {
				if (entry['subtype'] !== 'compact_boundary') break
				const meta = object({ value: entry['compactMetadata'] })
				const trigger = text({ value: meta?.['trigger'] }) || 'auto'
				transcript.items.push({
					kind: 'marker',
					id,
					at,
					text: trigger === 'manual' ? 'The conversation was compacted' : 'The conversation filled up and was compacted',
					isSummary: false,
				})
				break
			}
			case 'assistant': {
				if (message == null) break
				const model = text({ value: message['model'] })
				if (model !== '' && model !== '<synthetic>') transcript.model = model
				const usage = object({ value: message['usage'] })
				if (usage != null) {
					const total = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
						.map((key) => (typeof usage[key] === 'number' ? (usage[key] as number) : 0))
						.reduce((sum, count) => sum + count, 0)
					if (total > 0) transcript.contextTokens = total
				}
				let index = 0
				for (const block of blocks({ content: message['content'] })) {
					const blockId = `${id}-${index++}`
					switch (block['type']) {
						case 'text': {
							const said = text({ value: block['text'] }).trim()
							if (said !== '') transcript.items.push({ kind: 'reply', id: blockId, at, text: said, isError })
							break
						}
						case 'tool_use': {
							const toolId = text({ value: block['id'] }) || blockId
							const tool = text({ value: block['name'] }) || 'tool'
							const input = object({ value: block['input'] }) ?? {}
							steps.set(toolId, transcript.items.length)
							if (tool === 'mcp__bol__start_task' || tool === 'mcp__bol__message_task') {
								const isStart = tool === 'mcp__bol__start_task'
								transcript.items.push({
									kind: 'task',
									id: toolId,
									at,
									mention: {
										name: text({ value: input['name'] }) || 'Task',
										text: text({ value: input[isStart ? 'brief' : 'text'] }),
										isStart,
										reply: null,
									},
								})
								break
							}
							transcript.items.push({
								kind: 'step',
								id: toolId,
								at,
								step: {
									id: toolId,
									name: tool,
									label: stepLabel({ tool, input, home }),
									summary: summarize({ input, home }),
									result: null,
								},
							})
							break
						}
						default:
							break // thinking, redacted thinking: nothing a person can read
					}
				}
				break
			}
			case 'user': {
				if (message == null || entry['isMeta'] === true) break
				if (entry['isCompactSummary'] === true) {
					const content = message['content']
					const summary =
						typeof content === 'string'
							? content
							: blocks({ content })
									.map((block) => text({ value: block['text'] }))
									.join('\n\n')
					transcript.items.push({ kind: 'marker', id, at, text: summary.trim(), isSummary: true })
					break
				}
				if (typeof message['content'] === 'string') {
					const prompt = splitNotes({ said: message['content'] })
					if (prompt.text !== '' || prompt.notes.length > 0) transcript.items.push({ kind: 'prompt', id, at, prompt })
					break
				}
				const said: string[] = []
				for (const block of blocks({ content: message['content'] })) {
					switch (block['type']) {
						case 'tool_result': {
							const toolId = text({ value: block['tool_use_id'] })
							const index = steps.get(toolId)
							if (index == null) break
							const item = transcript.items[index]
							if (item?.kind === 'step') item.step.result = stepResult({ block })
							if (item?.kind === 'task') item.mention.reply = stepResult({ block }).text
							break
						}
						case 'text':
							said.push(text({ value: block['text'] }))
							break
						default:
							break
					}
				}
				if (said.length > 0) {
					const prompt = splitNotes({ said: said.join('\n\n') })
					if (prompt.text !== '' || prompt.notes.length > 0) transcript.items.push({ kind: 'prompt', id, at, prompt })
				}
				break
			}
			default:
				break // attachments, hook output, queue bookkeeping: everything that is not the conversation
		}
	}
	return transcript
}

/** What Bol said last, which is what a thread's row in the list shows. */
export function lastReply({ transcript }: { transcript: Transcript }): string | null {
	for (const item of [...transcript.items].reverse()) if (item.kind === 'reply') return item.text
	return null
}

/** The first thing asked: what the conversation is about, for a thread with no better name. */
export function firstRequest({ transcript }: { transcript: Transcript }): string | null {
	for (const item of transcript.items) if (item.kind === 'prompt' && item.prompt.text !== '') return item.prompt.text
	return null
}

/**
 * Everything a conversation can be searched by: what was asked, what was said, what each step did and
 * what a task was told to do. Tool results are left out on purpose -- they are the contents of files, so
 * a search for a word would match every conversation that ever read a file containing it, and the text
 * is kept in memory per transcript. The line that only says the conversation was compacted is left out
 * too: those are this parser's words, not anybody's, and they are in every long conversation.
 */
export function searchableText({ transcript }: { transcript: Transcript }): string {
	const parts: string[] = []
	for (const item of transcript.items) {
		switch (item.kind) {
			case 'prompt':
				parts.push(item.prompt.text, ...item.prompt.notes)
				break
			case 'reply':
				parts.push(item.text)
				break
			case 'step':
				parts.push(item.step.label, item.step.summary)
				break
			case 'task':
				parts.push(item.mention.name, item.mention.text, item.mention.reply ?? '')
				break
			case 'marker':
				if (item.isSummary) parts.push(item.text)
				break
		}
	}
	return parts.filter((part) => part !== '').join('\n')
}

/** The items grouped into turns: one request and everything that followed it, in order. */
export function turnsOf({ transcript }: { transcript: Transcript }): Turn[] {
	const turns: Turn[] = []
	const open = (): Turn => {
		const turn: Turn = {
			id: `turn-${turns.length}`,
			prompt: null,
			at: null,
			steps: [],
			tasks: [],
			markers: [],
			said: [],
			isError: false,
			elapsedMs: null,
		}
		turns.push(turn)
		return turn
	}
	let turn: Turn | null = null
	/** When the turn's last stamped entry happened, so "worked for 42s" is the turn and not the thread. */
	let lastAt: string | null = null
	const close = () => {
		if (turn == null || turn.at == null || lastAt == null) return
		turn.elapsedMs = Math.max(0, new Date(lastAt).getTime() - new Date(turn.at).getTime())
	}
	for (const item of transcript.items) {
		if (item.kind === 'prompt') {
			close()
			turn = open()
			turn.id = item.id
			turn.prompt = item.prompt
			turn.at = item.at
			lastAt = item.at
			continue
		}
		if (turn == null) turn = open()
		if (item.at != null) {
			lastAt = item.at
			turn.at ??= item.at
		}
		switch (item.kind) {
			case 'reply':
				turn.said.push(item.text)
				if (item.isError) turn.isError = true
				break
			case 'step':
				turn.steps.push(item.step)
				break
			case 'task':
				turn.tasks.push(item.mention)
				break
			case 'marker':
				turn.markers.push(item.text)
				break
		}
	}
	close()
	return turns
}
