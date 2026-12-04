import { describe, expect, test } from 'bun:test'
import { inputOf, lineFrom, totals, type SpendLine } from './spend'

function line({
	at = '2026-12-03T10:00:00.000Z',
	kind = 'tidy' as const,
	inputTokens = 0,
	cacheWriteTokens = 0,
	cacheReadTokens = 0,
	outputTokens = 0,
	usd = 0 as number | null,
}): SpendLine {
	return {
		at,
		kind,
		model: 'haiku',
		inputTokens,
		cacheWriteTokens,
		cacheReadTokens,
		outputTokens,
		usd,
		ms: 100,
		textChars: 40,
	}
}

describe('inputOf', () => {
	test('counts every token that was paid for on the way in', () => {
		// The split matters for the price, never for the size of the thing that was sent.
		expect(inputOf({ line: line({ inputTokens: 2, cacheWriteTokens: 16903, cacheReadTokens: 32498 }) })).toBe(49403)
	})
})

describe('totals', () => {
	test('adds up calls, tokens and dollars', () => {
		const sum = totals({
			lines: [
				line({ inputTokens: 100, outputTokens: 10, usd: 0.001 }),
				line({ inputTokens: 50, outputTokens: 5, usd: 0.002 }),
			],
		})
		expect(sum.calls).toBe(2)
		expect(sum.inputTokens).toBe(150)
		expect(sum.outputTokens).toBe(15)
		expect(sum.usd).toBeCloseTo(0.003, 6)
	})

	test('splits by what the call was for, because that is the question being asked', () => {
		const sum = totals({
			lines: [
				line({ kind: 'tidy', inputTokens: 100, usd: 0.001 }),
				line({ kind: 'ask', inputTokens: 900, usd: 0.05 }),
				line({ kind: 'ask', inputTokens: 100, usd: 0.01 }),
			],
		})
		expect(sum.byKind['tidy']).toEqual({ calls: 1, inputTokens: 100, usd: 0.001 })
		expect(sum.byKind['ask']?.calls).toBe(2)
		expect(sum.byKind['ask']?.inputTokens).toBe(1000)
	})

	test('since leaves out what came before it', () => {
		// "What did today cost" is the only version of this question worth answering; a total over all
		// time stops moving and stops meaning anything.
		const sum = totals({
			lines: [
				line({ at: '2026-12-01T09:00:00.000Z', inputTokens: 999 }),
				line({ at: '2026-12-03T09:00:00.000Z', inputTokens: 100 }),
			],
			since: new Date('2026-12-03T00:00:00.000Z'),
		})
		expect(sum.calls).toBe(1)
		expect(sum.inputTokens).toBe(100)
	})

	test('a call whose price was never reported still counts as a call', () => {
		// Dropping it would make the ledger quietly disagree with the log about how often Bol spent.
		const sum = totals({ lines: [line({ inputTokens: 100, usd: null })] })
		expect(sum.calls).toBe(1)
		expect(sum.inputTokens).toBe(100)
		expect(sum.usd).toBe(0)
	})

	test('nothing spent is zero, not an error', () => {
		expect(totals({ lines: [] })).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0, usd: 0, byKind: {} })
	})
})

describe('a line the brain sent', () => {
	// The brain reports a turn's cost over a pipe, as plain JSON. It is worth exactly as much trust as the
	// file is, which is why it comes back through the same door.
	const sent = {
		type: 'spend',
		kind: 'ask',
		model: 'claude-opus-5-5',
		inputTokens: 4,
		cacheWriteTokens: 12_000,
		cacheReadTokens: 30_000,
		outputTokens: 400,
		usd: 0.0421,
		ms: 9_300,
		textChars: 64,
	}

	test('becomes a line, dated by the host', () => {
		const line = lineFrom({ fields: sent })
		expect(line).not.toBeNull()
		expect(inputOf({ line: line! })).toBe(42_004)
		expect(line!.usd).toBe(0.0421)
		expect(line!.kind).toBe('ask')
		// The brain says what a turn cost, never when: the host is the one keeping a dated book.
		expect(Date.parse(line!.at)).toBeGreaterThan(0)
	})

	test('a kind this version has no name for is dropped, not shown', () => {
		// An older host must not print a word from a newer brain into a pane with no label for it.
		expect(lineFrom({ fields: { ...sent, kind: 'telepathy' } })).toBeNull()
		expect(lineFrom({ fields: { ...sent, kind: undefined } })).toBeNull()
	})

	test('a price it could not work out is null, not zero', () => {
		// The first turn after a resume: the running total it opens with was spent by a previous process
		// and written down there. Nothing is a truer answer than a made-up nothing.
		const line = lineFrom({ fields: { ...sent, usd: null } })
		expect(line!.usd).toBeNull()
		expect(line!.outputTokens).toBe(400)
	})

	test('compaction counts, because Bol starts it unasked', () => {
		expect(lineFrom({ fields: { ...sent, kind: 'compact', textChars: 0 } })!.kind).toBe('compact')
		expect(lineFrom({ fields: { ...sent, kind: 'task' } })!.kind).toBe('task')
	})
})
