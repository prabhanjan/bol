import { describe, expect, test } from 'bun:test'
import { remembered, suggestion, type Choices, type Suggested } from './preferred'

const ALL: Suggested[] = ['copy', 'ask', 'task']

function hint({ choices, app = 'code.exe', among = ALL }: { choices: Choices; app?: string | null; among?: Suggested[] }) {
	return suggestion({ choices, app, among })
}

describe('the suggested ending', () => {
	test('says nothing until there are enough captures', () => {
		expect(hint({ choices: { 'code.exe': { ask: 2 } } })).toBeNull()
		expect(hint({ choices: { 'code.exe': { ask: 3 } } })).toBe('ask')
	})

	test('needs a strict majority, not just the most', () => {
		// 3 ask, 3 task, 1 copy: the most popular is not what you usually do.
		expect(hint({ choices: { 'code.exe': { ask: 3, task: 3, copy: 1 } } })).toBeNull()
		expect(hint({ choices: { 'code.exe': { ask: 4, task: 3 } } })).toBe('ask')
	})

	test('never highlights dictate, which is what the shortcut already does', () => {
		expect(hint({ choices: { 'code.exe': { dictate: 9, ask: 1 } } })).toBeNull()
	})

	test('never highlights a button the bar is not drawing', () => {
		expect(hint({ choices: { 'slack.exe': { task: 5 } }, app: 'slack.exe', among: ['ask'] })).toBeNull()
		expect(hint({ choices: { 'slack.exe': { task: 5 } }, app: 'slack.exe', among: ['task'] })).toBe('task')
	})

	test('an app it has never seen, and no app at all, both say nothing', () => {
		expect(hint({ choices: { 'code.exe': { ask: 9 } }, app: 'notepad.exe' })).toBeNull()
		expect(hint({ choices: { 'code.exe': { ask: 9 } }, app: null })).toBeNull()
		expect(hint({ choices: {}, app: '' })).toBeNull()
	})

	test('the same app in different letters is the same app', () => {
		expect(hint({ choices: { 'code.exe': { ask: 5 } }, app: 'Code.exe' })).toBe('ask')
	})
})

describe('counting a capture', () => {
	test('adds one to the app it came from', () => {
		const once = remembered({ choices: {}, app: 'Code.exe', ending: 'ask' })
		expect(once).toEqual({ 'code.exe': { ask: 1 } })
		expect(remembered({ choices: once, app: 'code.exe', ending: 'ask' })).toEqual({ 'code.exe': { ask: 2 } })
	})

	test('leaves other apps alone', () => {
		const two = remembered({ choices: { 'slack.exe': { ask: 2 } }, app: 'code.exe', ending: 'dictate' })
		expect(two).toEqual({ 'slack.exe': { ask: 2 }, 'code.exe': { dictate: 1 } })
	})

	test('a capture with no app behind it changes nothing', () => {
		const before: Choices = { 'code.exe': { ask: 1 } }
		expect(remembered({ choices: before, app: null, ending: 'ask' })).toEqual(before)
	})

	test('halves a crowded app so a changed habit can catch up', () => {
		const crowded = remembered({ choices: { 'code.exe': { dictate: 30, ask: 10 } }, app: 'code.exe', ending: 'ask' })
		expect(crowded['code.exe']).toEqual({ dictate: 15, ask: 6 })
	})
})
