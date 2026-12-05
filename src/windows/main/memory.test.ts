// A memory is written once and read back weeks later, and the model that shaped it is not here to be
// asked what it meant. So the two halves worth checking are what the host makes of an answer -- including
// the answers that come back in the wrong shape -- and what actually lands on disk.
//
//   bun test src/windows

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Only the log: nothing reached from here spawns Claude or touches ~/.bol. `claude-auth` is left real
// because `remember()` is the one function that uses it and the one function not tested here -- a model
// call is not something a table can check.
mock.module('./log', () => ({ log: () => {} }))

const { fileContent, pointerFor, shaped, slugOf, titleOf, writeMemory } = await import('./memory')

const folder = mkdtempSync(join(tmpdir(), 'bol-memory-'))

beforeEach(() => {
	rmSync(folder, { recursive: true, force: true })
})

afterAll(() => {
	rmSync(folder, { recursive: true, force: true })
})

/** The answer Haiku is asked for, so a test only has to say which part of it it is spoiling. */
function answer({
	name = 'installer-signing',
	description = 'The installer is always signed before it ships.',
	type = 'project',
	fact = 'Every installer is signed before it ships, without exception.',
}: {
	name?: string
	description?: string
	type?: string
	fact?: string
} = {}) {
	return `<name>${name}</name>\n<description>${description}</description>\n<type>${type}</type>\n<fact>${fact}</fact>`
}

const SAID = 'um so remember that uh I always want the installer signed before it ships'

describe('what the host makes of an answer', () => {
	test('the four tags are taken as they were given', () => {
		const memory = shaped({ answer: answer(), text: SAID })
		expect(memory.name).toBe('installer-signing')
		expect(memory.description).toBe('The installer is always signed before it ships.')
		expect(memory.type).toBe('project')
		expect(memory.fact).toBe('Every installer is signed before it ships, without exception.')
	})

	test('a name with spaces and punctuation in it becomes a filename', () => {
		const memory = shaped({ answer: answer({ name: 'Installer Signing (Always!)' }), text: SAID })
		expect(memory.name).toBe('installer-signing-always')
	})

	test('a type nobody uses falls back rather than being written as given', () => {
		// The four are Claude Code's own, and a fifth would be a memory its reader cannot classify.
		expect(shaped({ answer: answer({ type: 'preference' }), text: SAID }).type).toBe('project')
	})

	test('a type in the wrong case is still that type', () => {
		expect(shaped({ answer: answer({ type: 'Reference' }), text: SAID }).type).toBe('reference')
	})

	test('an answer that wrote the frontmatter itself is read rather than thrown away', () => {
		// The likeliest wrong shape: the instruction describes a name, a description and a fact, which is
		// what frontmatter looks like.
		const written = [
			'---',
			'name: installer-signing',
			'description: The installer is signed before it ships.',
			'metadata:',
			'  type: feedback',
			'---',
			'',
			'Every installer is signed before it ships.',
		].join('\n')
		const memory = shaped({ answer: written, text: SAID })
		expect(memory.name).toBe('installer-signing')
		expect(memory.description).toBe('The installer is signed before it ships.')
		expect(memory.type).toBe('feedback')
		expect(memory.fact).toBe('Every installer is signed before it ships.')
	})

	test('an answer wrapped in a code fence loses the fence', () => {
		const memory = shaped({ answer: '```markdown\nEvery installer is signed.\n```', text: SAID })
		expect(memory.fact).toBe('Every installer is signed.')
	})

	test('nothing back at all still becomes a memory, in the words that were said', () => {
		// This is the point of the host holding the pen: a capture happens once, and a model that said
		// nothing is not a reason to lose one.
		const memory = shaped({ answer: '', text: SAID })
		expect(memory.fact).toBe(SAID)
		// Cut at a word, as every other lead in Bol is: a filename ending mid-word reads like a bug.
		expect(memory.name).toBe('um-so-remember-that-uh-i-always-want-the')
		expect(memory.description).toBe(SAID)
		expect(memory.type).toBe('project')
	})

	test('a fact with no name given is named after its own first line', () => {
		const memory = shaped({ answer: '<fact>Mehul prefers the scope sent as a PDF.</fact>', text: SAID })
		expect(memory.name).toBe('mehul-prefers-the-scope-sent-as-a-pdf')
	})

	test('a name that reduces to nothing still has a filename', () => {
		expect(slugOf({ name: '***' })).toBe('memory')
		expect(slugOf({ name: '' })).toBe('memory')
	})

	test('a long name is cut and never left ending in a hyphen', () => {
		const slug = slugOf({ name: 'the quick brown fox jumps over the lazy dog and keeps on going' })
		expect(slug.length).toBeLessThanOrEqual(48)
		expect(slug.endsWith('-')).toBe(false)
	})

	test('a long description is cut, because the index is one line a person scans', () => {
		const long = `${'alpha '.repeat(80)}end.`
		expect(shaped({ answer: answer({ description: long }), text: SAID }).description.length).toBeLessThanOrEqual(160)
	})

	test('the slug reads as prose in the index', () => {
		expect(titleOf({ slug: 'installer-signing' })).toBe('Installer signing')
		expect(titleOf({ slug: '' })).toBe('Memory')
	})
})

describe('what lands on disk', () => {
	const read = ({ file }: { file: string }) => readFileSync(join(folder, file), 'utf8')

	test('the file is Claude Code’s own auto-memory shape, with Bol named as its source', async () => {
		const memory = shaped({ answer: answer(), text: SAID })
		const at = new Date('2026-12-04T09:15:00.000Z')
		expect(fileContent({ memory, at })).toBe(
			[
				'---',
				'name: installer-signing',
				'description: The installer is always signed before it ships.',
				'metadata:',
				'  node_type: memory',
				'  type: project',
				'  source: bol',
				'  modified: 2026-12-04T09:15:00.000Z',
				'---',
				'',
				'Every installer is signed before it ships, without exception.',
				'',
			].join('\n'),
		)
	})

	test('the pointer is one line of Markdown with a link in it', () => {
		const memory = shaped({ answer: answer(), text: SAID })
		expect(pointerFor({ memory, file: 'installer-signing.md' })).toBe(
			'- [Installer signing](installer-signing.md) — The installer is always signed before it ships.\n',
		)
	})

	test('a memory written into a folder that does not exist yet makes it', async () => {
		const memory = shaped({ answer: answer(), text: SAID })
		expect(existsSync(folder)).toBe(false)
		const file = await writeMemory({ dir: folder, memory })
		expect(file).toBe('installer-signing.md')
		expect(read({ file })).toContain('Every installer is signed before it ships, without exception.')
	})

	test('the index gains its pointer, and keeps the ones already there', async () => {
		const first = shaped({ answer: answer(), text: SAID })
		const second = shaped({ answer: answer({ name: 'scope-as-pdf', description: 'Mehul wants a PDF.' }), text: SAID })
		await writeMemory({ dir: folder, memory: first })
		await writeMemory({ dir: folder, memory: second })
		const index = read({ file: 'MEMORY.md' })
		expect(index.split('\n').filter((line) => line.startsWith('- ')).length).toBe(2)
		expect(index).toContain('](installer-signing.md)')
		expect(index).toContain('](scope-as-pdf.md)')
	})

	test('two memories with the same name are two files, never one overwritten', async () => {
		// The one failure this route must not have: a memory is the only copy of something somebody said.
		const memory = shaped({ answer: answer(), text: SAID })
		expect(await writeMemory({ dir: folder, memory })).toBe('installer-signing.md')
		expect(await writeMemory({ dir: folder, memory })).toBe('installer-signing-2.md')
		expect(await writeMemory({ dir: folder, memory })).toBe('installer-signing-3.md')
		expect(read({ file: 'installer-signing-2.md' })).toContain('name: installer-signing')
	})

	test('the index is appended to rather than rewritten, whatever is already in it', async () => {
		// Claude Code appends to this file too, so the pointer goes on the end and nothing else is touched.
		const memory = shaped({ answer: answer(), text: SAID })
		await writeMemory({ dir: folder, memory })
		const before = read({ file: 'MEMORY.md' })
		await writeMemory({ dir: folder, memory: shaped({ answer: answer({ name: 'another-one' }), text: SAID }) })
		expect(read({ file: 'MEMORY.md' }).startsWith(before)).toBe(true)
	})
})
