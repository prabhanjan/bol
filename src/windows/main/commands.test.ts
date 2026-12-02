// Writing commands.json is the one thing Settings does that can destroy something: the file is the only
// copy of a command, and a save that half-worked would be worse than one that refused. So the round trip
// is checked for real -- a temporary file, the actual reader, the actual writer.
//
//   bun test src/windows

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const folder = mkdtempSync(join(tmpdir(), 'bol-commands-'))
const COMMANDS_FILE = join(folder, 'commands.json')

// commands.ts reaches for Electron to confirm a `run`, and for the real ~/.bol. Neither belongs in a test
// of what it writes, and the second would mean writing over the user's own commands.
// Both test files mock Electron, and the first one to register wins for the whole run -- so each has
// to offer everything the other test file's module imports, not only its own.
mock.module('electron', () => ({ dialog: {}, shell: {}, net: { fetch: () => Promise.reject(new Error('not in a test')) } }))
// Paths is redirected rather than replaced: a mock listing only the exports this file happens to need
// takes the others away from every module in the run, and the next one to import ~/.bol for something
// else (preferred.ts, for its counters) fails to load with no hint as to why.
const paths = await import('./paths')
mock.module('./paths', () => ({ ...paths, COMMANDS_FILE }))
mock.module('./log', () => ({ log: () => {} }))

const { readCommands, removeCommand, upsertCommand } = await import('./commands')

const HOSTS = { name: 'open-hosts', say: ['open hosts'], do: { kind: 'open', target: 'C:\\Windows' } }

/** A command as Settings hands one over: the shape main.ts builds from a draft. */
function draft({ name, say = ['say it'] }: { name: string; say?: string[] }) {
	return { name, say, needsConfirmation: false, do: { kind: 'open', target: 'C:\\Users' } }
}

beforeEach(() => {
	writeFileSync(COMMANDS_FILE, JSON.stringify([HOSTS], null, '\t') + '\n')
})

afterAll(() => {
	rmSync(folder, { recursive: true, force: true })
})

const onDisk = () => JSON.parse(readFileSync(COMMANDS_FILE, 'utf8')) as { name: string }[]

describe('writing commands.json', () => {
	test('a new command is added and reads back', () => {
		expect(upsertCommand({ was: null, draft: draft({ name: 'open-downloads' }) })).toBeNull()
		expect(readCommands().list.map((one) => one.name)).toEqual(['open-hosts', 'open-downloads'])
	})

	test('replacing keeps the position rather than moving it to the end', () => {
		upsertCommand({ was: null, draft: draft({ name: 'second' }) })
		expect(upsertCommand({ was: 'open-hosts', draft: draft({ name: 'open-hosts', say: ['hosts'] }) })).toBeNull()
		expect(onDisk().map((one) => one.name)).toEqual(['open-hosts', 'second'])
		expect(readCommands().list[0]?.say).toEqual(['hosts'])
	})

	test('a rename replaces the old one instead of leaving both', () => {
		expect(upsertCommand({ was: 'open-hosts', draft: draft({ name: 'hosts' }) })).toBeNull()
		expect(onDisk().map((one) => one.name)).toEqual(['hosts'])
	})

	test('a name that is already taken is refused, and nothing is written', () => {
		upsertCommand({ was: null, draft: draft({ name: 'second' }) })
		const problem = upsertCommand({ was: 'second', draft: draft({ name: 'open-hosts' }) })
		expect(problem).toContain('open-hosts')
		// Both are still there, under the names they had.
		expect(onDisk().map((one) => one.name)).toEqual(['open-hosts', 'second'])
	})

	test('a name the reader would reject is refused by the writer first', () => {
		// Otherwise Settings could write a file that Bol then refuses to read, and every command would go.
		const problem = upsertCommand({ was: null, draft: draft({ name: 'open hosts' }) })
		expect(problem).not.toBeNull()
		expect(onDisk()).toHaveLength(1)
	})

	test('a command with no phrase to say is refused', () => {
		expect(upsertCommand({ was: null, draft: draft({ name: 'silent', say: [] }) })).not.toBeNull()
		expect(onDisk()).toHaveLength(1)
	})

	test('a stray escape in a path is caught before it is written', () => {
		// "C:\bin" parses to a backspace and "in", which is valid JSON and a command that does nothing.
		const bad = { name: 'bad', say: ['bad'], do: { kind: 'open', target: 'C:\u0008in' } }
		expect(upsertCommand({ was: null, draft: bad })).not.toBeNull()
		expect(onDisk()).toHaveLength(1)
	})

	test('removing leaves the rest alone', () => {
		upsertCommand({ was: null, draft: draft({ name: 'second' }) })
		expect(removeCommand({ name: 'open-hosts' })).toBeNull()
		expect(onDisk().map((one) => one.name)).toEqual(['second'])
	})

	test('removing something that is not there is not an error', () => {
		expect(removeCommand({ name: 'never-existed' })).toBeNull()
		expect(onDisk()).toHaveLength(1)
	})
})
