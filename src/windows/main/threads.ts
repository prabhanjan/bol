// Which conversations are Bol's, and where each one's transcript is. The threads window reads this; it
// writes nothing but a deletion.
//
// Everything here is already on disk before this file existed, and that is the point. The brain keeps its
// own copy of every transcript (src/typescript/thread-archive.ts) in ~/.bol/threads, names each new
// conversation in ~/.bol/threads.jsonl, and files each task it starts in ~/.bol/tasks.jsonl. All three are
// written for the brain's own resume, not for a window -- so a threads window is a reader, and nothing had
// to be added to make replies readable. Its Mac counterpart is src/swift/threads/thread-store.swift.
//
// A transcript may still be only Claude Code's: a conversation from before the archive existed, or one
// the brain has not resumed since. So both places are looked in -- but where both have the file, Bol's
// own copy wins outright, and that is a correction to the Mac, which takes whichever file is bigger.
// Measured on one real conversation here: Claude Code's copy is 423 KB over 39 lines and holds one turn,
// Bol's is 328 KB over 65 lines and holds three. Claude Code's lines are fatter -- hook output, encoded
// command lines -- and its file is the one its own cleanup shortens and then deletes. Bytes were never
// what "fuller" meant; the archive is the record, and the other place is only a fallback.

import { appendFile, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseTranscript, searchableText, splitNotes, type Transcript } from './transcript'
import { CLAUDE_PROJECTS_DIR, SESSION_FILE, TASKS_FILE, THREADS_DIR, THREADS_FILE } from './paths'

/** Only ever a session id in a path, so a crafted index line cannot name a file outside these folders. */
const SESSION_ID = /^[0-9a-f-]{36}$/

/**
 * How far into a transcript to look for the first thing asked. Claude Code writes a run of bookkeeping
 * before the first message, and a long conversation's file is megabytes: the words are at the front or
 * they are not worth the read.
 */
const FIRST_WORDS_LINES = 400

/** One conversation, or one task's own session, as the window lists it. */
export type ThreadItem = {
	/** The Claude Code session id. */
	id: string
	/** The brain's task id, when this session is a task's; null for a conversation. */
	job: string | null
	/** The task's name, which is what it is called in the list. A conversation is named for its day. */
	name: string | null
	/** The conversation that started the task. */
	threadId: string | null
	startedAt: string
	lastAt: string
	/** The first thing asked, for the row to show -- a day on its own says very little. */
	firstWords: string
	/** Bol is talking in this one now: the Talk shortcut continues it. */
	isCurrent: boolean
}

export type ThreadList = {
	items: ThreadItem[]
	currentId: string | null
	/** Sessions the index names whose transcript is nowhere: Claude Code's cleanup got it first. */
	missing: number
}

type IndexRecord = { sessionId: string; job: string | null; at: string }
type TaskRecord = { taskId: string; name: string; sessionId: string; threadId: string | null; at: string }

async function lines({ file }: { file: string }): Promise<Record<string, unknown>[]> {
	const text = await readFile(file, 'utf8').catch(() => '')
	return text.split('\n').flatMap((line) => {
		if (line.trim() === '') return []
		try {
			const parsed: unknown = JSON.parse(line)
			return typeof parsed === 'object' && parsed != null ? [parsed as Record<string, unknown>] : []
		} catch {
			return [] // a half-written last line is not a broken index
		}
	})
}

function str({ value }: { value: unknown }): string | null {
	return typeof value === 'string' && value !== '' ? value : null
}

/**
 * The index merged per session: the first start wins, so a conversation keeps the instant it began, and
 * the latest job wins, because a request moved to the background becomes one.
 */
function indexOf({ records }: { records: Record<string, unknown>[] }): {
	threads: Map<string, IndexRecord>
	deleted: Set<string>
} {
	const deleted = new Set<string>()
	const threads = new Map<string, IndexRecord>()
	for (const record of records) {
		const sessionId = str({ value: record['sessionId'] })
		if (sessionId == null || !SESSION_ID.test(sessionId)) continue
		if (record['isDeleted'] === true) {
			deleted.add(sessionId)
			threads.delete(sessionId)
			continue
		}
		const at = str({ value: record['at'] })
		if (at == null) continue
		const existing = threads.get(sessionId)
		threads.set(sessionId, {
			sessionId,
			job: str({ value: record['job'] }) ?? existing?.job ?? null,
			at: existing?.at ?? at,
		})
	}
	return { threads, deleted }
}

/** The latest line per task, since a task gets a new one each time its session changes. */
function tasksOf({ records }: { records: Record<string, unknown>[] }): Map<string, TaskRecord> {
	const tasks = new Map<string, TaskRecord>()
	for (const record of records) {
		const taskId = str({ value: record['taskId'] })
		if (taskId == null) continue
		if (record['isDeleted'] === true) {
			tasks.delete(taskId)
			continue
		}
		const name = str({ value: record['name'] })
		const sessionId = str({ value: record['sessionId'] })
		const at = str({ value: record['at'] })
		if (name == null || sessionId == null || at == null || !SESSION_ID.test(sessionId)) continue
		const threadId = str({ value: record['threadId'] })
		tasks.set(taskId, { taskId, name, sessionId, threadId, at: tasks.get(taskId)?.at ?? at })
	}
	return tasks
}

/** Every transcript Bol can see, by session id: Claude Code's where that is all there is, Bol's wherever it has one. */
async function transcriptFiles(): Promise<Map<string, { file: string; lastAt: string }>> {
	const found = new Map<string, { file: string; lastAt: string }>()
	const consider = async ({ file, id, isOwn }: { file: string; id: string; isOwn: boolean }) => {
		const info = await stat(file).catch(() => null)
		if (info == null) return
		if (!isOwn && found.has(id)) return
		found.set(id, { file, lastAt: new Date(info.mtimeMs).toISOString() })
	}
	const projects = await readdir(CLAUDE_PROJECTS_DIR).catch(() => [] as string[])
	for (const project of projects) {
		const names = await readdir(join(CLAUDE_PROJECTS_DIR, project)).catch(() => [] as string[])
		for (const name of names) {
			if (!name.endsWith('.jsonl')) continue
			const id = name.slice(0, -'.jsonl'.length)
			if (!SESSION_ID.test(id)) continue
			await consider({ file: join(CLAUDE_PROJECTS_DIR, project, name), id, isOwn: false })
		}
	}
	for (const name of await readdir(THREADS_DIR).catch(() => [] as string[])) {
		if (!name.endsWith('.jsonl')) continue
		const id = name.slice(0, -'.jsonl'.length)
		if (!SESSION_ID.test(id)) continue
		await consider({ file: join(THREADS_DIR, name), id, isOwn: true })
	}
	return found
}

/** What each transcript opened with, kept until the file changes: the list is redrawn every few seconds. */
const firstWordsCache = new Map<string, { lastAt: string; words: string }>()

/**
 * The first thing asked, read from the front of the file rather than by parsing all of it. A whole
 * transcript is megabytes and the list wants one line from each.
 */
async function firstWords({ file, lastAt }: { file: string; lastAt: string }): Promise<string> {
	const cached = firstWordsCache.get(file)
	if (cached?.lastAt === lastAt) return cached.words
	const text = await readFile(file, 'utf8').catch(() => '')
	let words = ''
	let seen = 0
	for (const line of text.split('\n')) {
		if (seen++ > FIRST_WORDS_LINES) break
		if (!line.includes('"type":"user"')) continue
		try {
			const entry = JSON.parse(line) as Record<string, unknown>
			if (entry['type'] !== 'user' || entry['isMeta'] === true || entry['isCompactSummary'] === true) continue
			const message = entry['message'] as Record<string, unknown> | undefined
			const content = message?.['content']
			const said =
				typeof content === 'string'
					? content
					: Array.isArray(content)
						? content
								.filter((block): block is Record<string, unknown> => typeof block === 'object' && block != null)
								.filter((block) => block['type'] === 'text')
								.map((block) => (typeof block['text'] === 'string' ? block['text'] : ''))
								.join('\n\n')
						: ''
			const asked = splitNotes({ said }).text
			if (asked === '') continue
			words = asked.split('\n')[0]?.slice(0, 200) ?? ''
			break
		} catch {
			continue
		}
	}
	firstWordsCache.set(file, { lastAt, words })
	return words
}

/** Every conversation and task Bol knows of, whatever last did something first. */
export async function readThreads(): Promise<ThreadList> {
	const { threads, deleted } = indexOf({ records: await lines({ file: THREADS_FILE }) })
	const tasks = tasksOf({ records: await lines({ file: TASKS_FILE }) })
	const files = await transcriptFiles()
	const current = (await readFile(SESSION_FILE, 'utf8').catch(() => '')).trim()
	const currentId = current === '' ? null : current

	const byTaskSession = new Map([...tasks.values()].map((task) => [task.sessionId, task]))
	const ids = new Set([...threads.keys(), ...byTaskSession.keys()])
	const items: ThreadItem[] = []
	let missing = 0
	for (const id of ids) {
		if (deleted.has(id)) continue
		const file = files.get(id)
		if (file == null) {
			missing++
			continue
		}
		const task = byTaskSession.get(id)
		const record = threads.get(id)
		const startedAt = task?.at ?? record?.at ?? file.lastAt
		items.push({
			id,
			job: task?.taskId ?? record?.job ?? null,
			name: task?.name ?? null,
			threadId: task?.threadId ?? null,
			startedAt,
			lastAt: file.lastAt,
			firstWords: await firstWords({ file: file.file, lastAt: file.lastAt }),
			isCurrent: id === currentId,
		})
	}
	items.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))
	return { items, currentId, missing }
}

/**
 * What each transcript can be searched by, kept until its file changes. Held folded for comparison, so a
 * search is a substring test and not a second pass over every conversation on every keystroke.
 */
const searchCache = new Map<string, { lastAt: string; text: string }>()

/** Which sweep is the live one: an older one stops where it is, keeping whatever it managed to read. */
let sweep = 0

/**
 * Which of these conversations have the words in them. Null when a newer search took over, so half a
 * sweep is never shown as the answer -- the window asked for one query and would be drawing another's.
 *
 * The ids come from the window rather than from the index, so a search covers exactly the rows on screen
 * and not the hundreds of other Claude Code transcripts a PC that is used for work has. Each file is
 * awaited in turn, which lets everything else the main process owes somebody -- the tray, a capture, the
 * brain's own output -- through between files: parsing one transcript is milliseconds, parsing forty back
 * to back is a window that has stopped.
 */
export async function searchThreads({
	query,
	ids,
	home,
}: {
	query: string
	ids: string[]
	home: string
}): Promise<string[] | null> {
	const mine = ++sweep
	const needle = query.trim().toLowerCase()
	if (needle === '') return []
	const files = await transcriptFiles()
	const found: string[] = []
	for (const id of ids) {
		if (sweep !== mine) return null
		const file = files.get(id)
		if (file == null) continue
		const cached = searchCache.get(file.file)
		let text = cached?.lastAt === file.lastAt ? cached.text : null
		if (text == null) {
			const read = await readFile(file.file, 'utf8').catch(() => '')
			text = searchableText({ transcript: parseTranscript({ text: read, home }) }).toLowerCase()
			searchCache.set(file.file, { lastAt: file.lastAt, text })
		}
		if (text.includes(needle)) found.push(id)
	}
	return sweep === mine ? found : null
}

/** One conversation, read and reduced to what can be shown. Null when its transcript has gone. */
export async function readThread({ id, home }: { id: string; home: string }): Promise<Transcript | null> {
	if (!SESSION_ID.test(id)) return null
	const file = (await transcriptFiles()).get(id)
	if (file == null) return null
	const text = await readFile(file.file, 'utf8').catch(() => null)
	if (text == null) return null
	return parseTranscript({ text, home })
}

/**
 * Delete a conversation from this PC: Bol's copy, Claude Code's, the subagent transcripts beside them,
 * and the tasks it started. The index lines are marked deleted rather than removed, because the index is
 * append-only and shared with the brain -- rewriting a file something else is appending to is how lines
 * get lost. Tell the brain first (`forgetThread`), so the files go once it has let go of them.
 */
export async function forgetThread({ id }: { id: string }): Promise<void> {
	if (!SESSION_ID.test(id)) return
	const filed = tasksOf({ records: await lines({ file: TASKS_FILE }) })
	const tasks = [...filed.values()].filter((task) => task.threadId === id)
	const sessions = [id, ...tasks.map((task) => task.sessionId)]
	const projects = await readdir(CLAUDE_PROJECTS_DIR).catch(() => [] as string[])
	for (const session of sessions) {
		for (const folder of [THREADS_DIR, ...projects.map((project) => join(CLAUDE_PROJECTS_DIR, project))]) {
			await rm(join(folder, `${session}.jsonl`), { force: true }).catch(() => {})
			await rm(join(folder, session), { recursive: true, force: true }).catch(() => {})
		}
	}
	const at = new Date().toISOString()
	await appendFile(THREADS_FILE, `${JSON.stringify({ sessionId: id, isDeleted: true, at })}\n`).catch(() => {})
	for (const task of tasks) {
		await appendFile(TASKS_FILE, `${JSON.stringify({ taskId: task.taskId, isDeleted: true, at })}\n`).catch(() => {})
	}
}
