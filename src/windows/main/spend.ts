// What Bol's model calls cost: one line per call in `~/.bol/spend.jsonl`, and the totals Settings shows.
//
// Most of Bol costs nothing, and that is the point of it. A dictation makes no model call at all; filing
// a task goes to Tasker's own ingest seam as raw text and is shaped there. What does spend is the tidy-up
// pass over a dictation, Ask Claude and the work it hands to a task, and the compaction Bol runs on its
// own conversation unasked. This file is how you find out which, and how much.
//
// It is its own file rather than a field on a capture because the price is never known when the capture is
// written -- tidy runs mid-dictation and an answer arrives long after -- and because captures.jsonl is the
// only copy of anything said, which is a thing to append to and never to go back and rewrite.
//
// The numbers come from the model, not from a guess here: `claude -p --output-format json` reports its own
// usage and cost, and the brain's result message carries the same. A tariff table in this file would be
// wrong the week the prices change, and wrong silently.

import { appendFile, readFile } from 'node:fs/promises'
import { log } from './log'
import { SPEND_FILE } from './paths'

/** How far back the Cost pane reaches. Everything older stays in the file. */
const SPEND_LIMIT = 2000

/** What a call was for. Not the router's `RouteName`: most routes never reach a model at all. */
export type SpendKind = 'tidy' | 'ask' | 'task' | 'compact' | 'memory'

/**
 * `compact` is on this list because Bol starts it unasked. When a conversation outgrows its window Bol
 * compacts it rather than lose it, which is a model call the user never made and would otherwise never
 * see -- and on a long day it is not a small one.
 */
const KINDS: SpendKind[] = ['tidy', 'ask', 'task', 'compact', 'memory']

/**
 * Input is split the way the model bills it. A cached read is a tenth of the price of a fresh token and a
 * cache write is a quarter more than one, so a single "input" number would hide the one lever that
 * actually moves the bill: whether the prompt in front of the words stayed identical between calls.
 */
export type SpendLine = {
	at: string
	kind: SpendKind
	model: string
	inputTokens: number
	cacheWriteTokens: number
	cacheReadTokens: number
	outputTokens: number
	/** What the model said it cost, in dollars. Null when it did not say. */
	usd: number | null
	ms: number
	/** How many characters of the user's own words went in, to put the overhead in proportion. */
	textChars: number
	/** Set when the call ran with the trimmed prompt, so the two can be compared honestly. */
	isLean?: boolean
}

export type SpendTotals = {
	calls: number
	inputTokens: number
	outputTokens: number
	usd: number
	byKind: Record<string, { calls: number; inputTokens: number; usd: number }>
}

/** Every token that was paid for on the way in, however it was billed. */
export function inputOf({ line }: { line: SpendLine }): number {
	return line.inputTokens + line.cacheWriteTokens + line.cacheReadTokens
}

export function logSpend({ line }: { line: SpendLine }) {
	log({
		msg: `spend: ${line.kind} ${line.model} in=${inputOf({ line })} out=${line.outputTokens} ${
			line.usd == null ? 'cost unknown' : `$${line.usd.toFixed(5)}`
		} (${line.ms}ms${line.isLean === true ? ', lean' : ''})`,
	})
	// Losing a ledger line is never worth failing a dictation over.
	void appendFile(SPEND_FILE, JSON.stringify(line) + '\n').catch(() => {})
}

/**
 * Anything shaped like a line becomes one, or becomes nothing: a line read back from the file, and the
 * brain's `spend` event, which crosses a process boundary as plain JSON and so is worth no more trust
 * than the file is. An unrecognised kind is dropped rather than shown, so a newer brain talking to an
 * older host cannot put a word in the pane that the pane has no name for.
 */
export function lineFrom({ fields }: { fields: Record<string, unknown> }): SpendLine | null {
	const number = ({ key }: { key: string }) => (typeof fields[key] === 'number' ? (fields[key] as number) : 0)
	const kind = fields['kind']
	if (typeof kind !== 'string' || !KINDS.includes(kind as SpendKind)) return null
	return {
		// The brain reports what a turn cost, not when: the host is the one keeping a dated ledger.
		at: typeof fields['at'] === 'string' ? fields['at'] : new Date().toISOString(),
		kind: kind as SpendKind,
		model: typeof fields['model'] === 'string' ? fields['model'] : 'unknown',
		inputTokens: number({ key: 'inputTokens' }),
		cacheWriteTokens: number({ key: 'cacheWriteTokens' }),
		cacheReadTokens: number({ key: 'cacheReadTokens' }),
		outputTokens: number({ key: 'outputTokens' }),
		usd: typeof fields['usd'] === 'number' ? (fields['usd'] as number) : null,
		ms: number({ key: 'ms' }),
		textChars: number({ key: 'textChars' }),
		...(fields['isLean'] === true ? { isLean: true } : {}),
	}
}

function parse({ text }: { text: string }): SpendLine | null {
	try {
		const fields = JSON.parse(text) as Record<string, unknown>
		// A line in the file without a time cannot be placed in a day, and a day is what the pane totals.
		if (typeof fields['at'] !== 'string') return null
		return lineFrom({ fields })
	} catch {
		// A half-written last line, or a file somebody edited. One bad line is not a broken ledger.
		return null
	}
}

/** Newest first. */
export async function readSpend(): Promise<SpendLine[]> {
	let text: string
	try {
		text = await readFile(SPEND_FILE, 'utf8')
	} catch {
		return []
	}
	return text
		.split('\n')
		.filter((line) => line.trim() !== '')
		.slice(-SPEND_LIMIT)
		.reverse()
		.flatMap((line) => {
			const parsed = parse({ text: line })
			return parsed == null ? [] : [parsed]
		})
}

/**
 * `since` is what makes the pane answer the question worth asking -- "what did today cost" rather than
 * "what has this ever cost" -- because a total over all time stops moving and stops meaning anything.
 */
export function totals({ lines, since }: { lines: SpendLine[]; since?: Date }): SpendTotals {
	const from = since == null ? 0 : since.getTime()
	const sum: SpendTotals = { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0, byKind: {} }
	for (const line of lines) {
		if (new Date(line.at).getTime() < from) continue
		const input = inputOf({ line })
		sum.calls += 1
		sum.inputTokens += input
		sum.outputTokens += line.outputTokens
		sum.usd += line.usd ?? 0
		const kind = (sum.byKind[line.kind] ??= { calls: 0, inputTokens: 0, usd: 0 })
		kind.calls += 1
		kind.inputTokens += input
		kind.usd += line.usd ?? 0
	}
	return sum
}
