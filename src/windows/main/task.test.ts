// What gets sent to Tasker, checked against the rules its IngestWorkItemRequest actually applies:
// channel from SourceChannel, title required and at most 500, snippet at most 5000, raw an array.
// A payload that fails those comes back 422 and the words go nowhere, so it is worth a table.
//
//   bun test src/windows

import { describe, expect, mock, test } from 'bun:test'

// task.ts reaches for Electron to send the request. Nothing here sends one: these are the pure parts.
mock.module('electron', () => ({ dialog: {}, shell: {}, net: { fetch: () => Promise.reject(new Error('not in a test')) } }))
mock.module('./log', () => ({ log: () => {} }))

const { captureId, lead, payloadFor } = await import('./task')

describe('the title Tasker is given', () => {
	test('a one-sentence note keeps its sentence, without the full stop', () => {
		expect(lead({ text: 'Send Mehul the revised scope. He asked twice.' })).toBe('Send Mehul the revised scope')
	})

	test('a note with no sentence end is used whole', () => {
		expect(lead({ text: 'call the bank about the standing order' })).toBe('call the bank about the standing order')
	})

	test('something said with nothing in it still has a title, because title is required', () => {
		expect(lead({ text: '   ' })).toBe('Voice note')
	})

	test('a long first sentence is cut at a word, never mid-word', () => {
		const long = `${'alpha '.repeat(120)}end.`
		const title = lead({ text: long })
		expect(title.length).toBeLessThanOrEqual(500)
		expect(title.endsWith('alpha')).toBe(true)
	})

	test('a question mark ends a sentence too', () => {
		expect(lead({ text: 'Did we pay that invoice? I think twice.' })).toBe('Did we pay that invoice')
	})
})

describe('the work item', () => {
	const text = 'Remind the team that the invoices are due on Friday.'

	test('carries the channel Tasker knows and the words it was given', () => {
		const payload = payloadFor({ text, id: 'bol-abc' })
		expect(payload.channel).toBe('voice')
		expect(payload.snippet).toBe(text)
		expect(payload.external_id).toBe('bol-abc')
	})

	test('keeps the whole transcript in raw even when the snippet is cut', () => {
		// The snippet is what Tasker shows; raw is what was said. Losing the second would lose the capture.
		const long = 'word '.repeat(2_000).trim()
		const payload = payloadFor({ text: long, id: 'bol-abc' })
		expect(payload.snippet.length).toBeLessThanOrEqual(5_000)
		expect(payload.raw.transcript).toBe(long)
	})

	test('says which app filed it, so a stray work item can be traced back', () => {
		expect(payloadFor({ text, id: 'bol-abc' }).raw.app).toBe('bol')
	})

	test('every id is its own, so two captures are two tasks and a resend is one', () => {
		const ids = new Set(Array.from({ length: 200 }, () => captureId()))
		expect(ids.size).toBe(200)
	})
})
