// Sending a capture to Tasker.
//
// The contract is not invented here. `POST /api/work-items` is Tasker's own ingest seam -- the one
// tasker-capture already speaks -- Sanctum-authenticated, validated by IngestWorkItemRequest, and deduped
// on (channel, external_id) so a resend cannot double-file.
//
// **Bol sends the words and where they came from, and nothing else.** What the note means, and whether it
// is one task or three, is Tasker's prompt to run; it owns that and runs it on ingest. Putting a shaping
// pass in front of it would be the same job done twice, by two models, with the second one working from
// the first one's guess rather than from what was actually said.

import { net } from 'electron'
import type { Config } from './config'
import { log } from './log'

/** What IngestWorkItemRequest will take. Longer than this is refused outright, so it is cut here. */
const TITLE_LIMIT = 500
const SNIPPET_LIMIT = 5_000
/** Long enough for a local site that is paging in, short enough that the bar does not hang on it. */
const TIMEOUT_MS = 15_000

/**
 * A readable opening line for a transcript: the first sentence when there is one worth using, otherwise a
 * clean cut at a word. Tasker shows this as the title, so a title ending mid-word reads like a bug.
 */
export function lead({ text }: { text: string }): string {
	const trimmed = text.trim()
	if (trimmed === '') return 'Voice note'
	const stop = trimmed.search(/[.?!]/)
	const first = stop > 0 ? trimmed.slice(0, stop) : trimmed
	if (first.length <= TITLE_LIMIT) return first
	const cut = first.slice(0, TITLE_LIMIT)
	const space = cut.lastIndexOf(' ')
	return space > TITLE_LIMIT / 2 ? cut.slice(0, space) : cut
}

/** One work item, in the shape IngestWorkItemRequest validates. */
export function payloadFor({ text, id }: { text: string; id: string }) {
	return {
		channel: 'voice',
		title: lead({ text }),
		snippet: text.slice(0, SNIPPET_LIMIT),
		external_id: id,
		raw: { transcript: text, capture_id: id, app: 'bol' },
	}
}

/** An id of this capture's own, so sending the same words twice is two tasks and a resend is one. */
export function captureId(): string {
	return `bol-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Why a request never got an answer. `fetch` reports every one of them as "fetch failed" and puts the
 * real reason in `cause`, which is the one thing worth having in the log: a name that cannot be
 * reached, a port with nothing on it and a certificate that will not verify look identical without it.
 */
function whyItFailed({ error }: { error: unknown }): string {
	const parts: string[] = []
	let at: unknown = error
	for (let depth = 0; depth < 4 && at instanceof Error; depth++) {
		const code = (at as Error & { code?: string }).code
		parts.push(code == null ? at.message : `${code}: ${at.message}`)
		at = (at as Error & { cause?: unknown }).cause
	}
	return parts.join(' <- ')
}

/** The short end of the same thing, for the one line the bar has room for. */
function shortly({ error }: { error: unknown }): string {
	let at: unknown = error
	while (at instanceof Error) {
		const code = (at as Error & { code?: string }).code
		if (code != null) return code
		at = (at as Error & { cause?: unknown }).cause
	}
	return error instanceof Error && error.name === 'TimeoutError' ? 'took too long' : 'could not be reached'
}

/** What a status code means, worded for a bar that shows one line. */
function wording({ status, body }: { status: number; body: string }): string {
	if (status === 401 || status === 403) return 'Tasker would not take that token.'
	if (status === 404 || status === 405) return 'That endpoint does not accept a task. Check the URL.'
	if (status === 422) {
		const said = (() => {
			try {
				const parsed = JSON.parse(body) as { message?: string }
				return typeof parsed.message === 'string' ? parsed.message : ''
			} catch {
				return ''
			}
		})()
		return said === '' ? 'Tasker refused the task.' : `Tasker refused it: ${said}`
	}
	return `Tasker answered ${status}.`
}

/**
 * Post one capture. Never logs the token, and never puts it anywhere but the Authorization header -- which
 * is also why the endpoint has to be one you set yourself rather than one that can arrive from anywhere.
 */
export async function sendTask({
	text,
	id,
	config,
}: {
	text: string
	id: string
	config: Config
}): Promise<{ isError: boolean; message: string }> {
	const endpoint = (config.taskEndpoint ?? '').trim()
	if (endpoint === '') return { isError: true, message: 'No task endpoint yet: Settings, then Actions.' }
	const token = (config.taskToken ?? '').trim()
	if (token === '') return { isError: true, message: 'Tasker needs a token: Settings, then Actions.' }

	let response: Response
	try {
		// Electron's own stack, not Node's: it uses the system certificate store (which is where Herd put
		// its CA) and the system proxy, and it is the documented way to make a request from main.
		response = await net.fetch(endpoint, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json',
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(payloadFor({ text, id })),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
	} catch (e) {
		log({ msg: `task: ${endpoint} failed -- ${whyItFailed({ error: e })}` })
		return { isError: true, message: `Tasker could not be reached (${shortly({ error: e })}).` }
	}

	const body = await response.text().catch(() => '')
	if (!response.ok) {
		log({ msg: `task: ${response.status} from ${endpoint} -- ${body.slice(0, 200)}` })
		return { isError: true, message: wording({ status: response.status, body }) }
	}
	const title = (() => {
		try {
			const parsed = JSON.parse(body) as { title?: string }
			return typeof parsed.title === 'string' ? parsed.title : ''
		} catch {
			return ''
		}
	})()
	log({ msg: `task: filed ${id} as "${title === '' ? lead({ text }) : title}"` })
	return { isError: false, message: `Filed in Tasker: ${title === '' ? lead({ text }) : title}` }
}
