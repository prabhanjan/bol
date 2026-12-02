import { describe, expect, test } from 'bun:test'
import { correct, type Replacement } from './dictionary'

const list: Replacement[] = [
	{ from: 'claude code', to: 'Claude Code' },
	{ from: 'claude', to: 'Claude' },
	{ from: 'tech shoe', to: 'Techshu' },
	{ from: 'ios', to: 'iOS' },
]

function fixed({ text, entries = list }: { text: string; entries?: Replacement[] }): string {
	return correct({ text, entries })
}

describe('the spoken dictionary', () => {
	test('writes a phrase the way the list says', () => {
		expect(fixed({ text: 'open claude code please' })).toBe('open Claude Code please')
	})

	test('the longer phrase wins, wherever it sits in the list', () => {
		// "claude" alone is also an entry, and it comes second; it must not take the first word of the pair.
		expect(fixed({ text: 'claude code and claude' })).toBe('Claude Code and Claude')
	})

	test('ignores the case it was heard in', () => {
		expect(fixed({ text: 'Tech Shoe shipped it' })).toBe('Techshu shipped it')
	})

	test('only whole words', () => {
		expect(fixed({ text: 'the iosphere of claudes' })).toBe('the iosphere of claudes')
	})

	test('a replacement is not itself replaced', () => {
		// "iOS" would match an entry for "os" if the pass ran twice over its own output.
		expect(fixed({ text: 'on ios', entries: [...list, { from: 'os', to: 'operating system' }] })).toBe(
			'on iOS',
		)
	})

	test('keeps punctuation and spacing exactly as it was', () => {
		expect(fixed({ text: 'claude, and claude code.' })).toBe('Claude, and Claude Code.')
	})

	test('a phrase that ends in punctuation needs no word edge after it', () => {
		expect(fixed({ text: 'written in c++ mostly', entries: [{ from: 'c++', to: 'C++' }] })).toBe(
			'written in C++ mostly',
		)
	})

	test('a dollar sign in the replacement is text, not a pattern', () => {
		expect(fixed({ text: 'it costs ten', entries: [{ from: 'ten', to: '$10' }] })).toBe('it costs $10')
	})

	test('the first of two entries for the same words wins', () => {
		const twice: Replacement[] = [
			{ from: 'bol', to: 'Bol' },
			{ from: 'BOL', to: 'B.O.L.' },
		]
		expect(fixed({ text: 'ask bol', entries: twice })).toBe('ask Bol')
	})

	test('an entry with nothing in it is ignored rather than matching everywhere', () => {
		expect(fixed({ text: 'nothing to do', entries: [{ from: '   ', to: 'x' }] })).toBe('nothing to do')
	})

	test('an empty list and empty text are both left alone', () => {
		expect(fixed({ text: 'untouched', entries: [] })).toBe('untouched')
		expect(fixed({ text: '' })).toBe('')
	})

	test('works on a script with no capitals of its own', () => {
		expect(fixed({ text: 'मैं claude से बात', entries: [{ from: 'claude', to: 'Claude' }] })).toBe(
			'मैं Claude से बात',
		)
	})
})
