import { describe, expect, test } from 'bun:test'
import { inputOf, totals, type SpendLine } from './spend'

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
			lines: [line({ inputTokens: 100, outputTokens: 10, usd: 0.001 }), line({ inputTokens: 50, outputTokens: 5, usd: 0.002 })],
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
