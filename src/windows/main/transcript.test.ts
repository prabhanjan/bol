// A table over Claude Code's transcript format, which is somebody else's file and can change under us.
// The window shows what this file says it shows, so a conversation that stops reading back is a failure
// here rather than something noticed by eye three days later.
//
//   bun test src/windows

import { describe, expect, test } from 'bun:test'
import { displayName, lastReply, parseTranscript, searchableText, splitNotes, stepLabel, turnsOf } from './transcript'

/** The entries a real file carries, in the order a real turn writes them. */
function lines({ entries }: { entries: Record<string, unknown>[] }): string {
	return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
}

type Said = { text: string; at?: string; uuid?: string }

function asked({ text, at = '2026-12-02T04:50:38.288Z', uuid = 'ask-1' }: Said) {
	return { type: 'user', uuid, timestamp: at, message: { role: 'user', content: text } }
}

function said({ text, at = '2026-12-02T04:50:41.000Z', uuid = 'say-1' }: Said) {
	return {
		type: 'assistant',
		uuid,
		timestamp: at,
		message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text }] },
	}
}

function used({
	tool,
	input,
	id = 'toolu_1',
	at = '2026-12-02T04:50:40.000Z',
}: {
	tool: string
	input: Record<string, unknown>
	id?: string
	at?: string
}) {
	return {
		type: 'assistant',
		uuid: `use-${id}`,
		timestamp: at,
		message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] },
	}
}

function answered({ id = 'toolu_1', text, isError = false }: { id?: string; text: string; isError?: boolean }) {
	return {
		type: 'user',
		uuid: `result-${id}`,
		timestamp: '2026-12-02T04:50:40.500Z',
		message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
	}
}

describe('a conversation read back', () => {
	test('what was asked and what came back, in order', () => {
		const transcript = parseTranscript({
			text: lines({ entries: [asked({ text: 'what is on my calendar' }), said({ text: 'Nothing until four.' })] }),
		})
		expect(transcript.items.map((item) => item.kind)).toEqual(['prompt', 'reply'])
		expect(lastReply({ transcript })).toBe('Nothing until four.')
		expect(transcript.model).toBe('claude-opus-5-5')
	})

	test('a step keeps what it answered', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					asked({ text: 'read the config' }),
					used({ tool: 'Read', input: { file_path: 'C:\\Users\\me\\.bol\\windows.json' } }),
					answered({ text: '{ "isSpeechEnabled": true }' }),
					said({ text: 'Speech is on.' }),
				],
			}),
			home: 'C:\\Users\\me',
		})
		const [turn] = turnsOf({ transcript })
		expect(turn?.steps).toHaveLength(1)
		expect(turn?.steps[0]?.label).toBe('Read windows.json')
		expect(turn?.steps[0]?.result?.text).toBe('{ "isSpeechEnabled": true }')
		expect(turn?.said).toEqual(['Speech is on.'])
	})

	test('a turn is one request and everything after it', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					asked({ text: 'first', at: '2026-12-02T04:50:00.000Z', uuid: 'a1' }),
					used({ tool: 'Bash', input: { description: 'Run the tests' }, at: '2026-12-02T04:50:10.000Z' }),
					answered({ text: 'ok' }),
					said({ text: 'They pass.', at: '2026-12-02T04:50:42.000Z', uuid: 's1' }),
					asked({ text: 'second', at: '2026-12-02T04:51:00.000Z', uuid: 'a2' }),
					said({ text: 'Done.', at: '2026-12-02T04:51:03.000Z', uuid: 's2' }),
				],
			}),
		})
		const turns = turnsOf({ transcript })
		expect(turns).toHaveLength(2)
		expect(turns[0]?.prompt?.text).toBe('first')
		expect(turns[0]?.steps.map((step) => step.label)).toEqual(['Run the tests'])
		expect(turns[0]?.elapsedMs).toBe(42_000)
		expect(turns[1]?.prompt?.text).toBe('second')
		expect(turns[1]?.steps).toHaveLength(0)
	})

	test("a task Bol started is a card of its own, not a tool row", () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					asked({ text: 'look into the failing test in the background' }),
					used({ tool: 'mcp__bol__start_task', input: { name: 'Failing test', brief: 'Find out why it fails' } }),
					answered({ text: 'Started task "Failing test".' }),
				],
			}),
		})
		const [turn] = turnsOf({ transcript })
		expect(turn?.steps).toHaveLength(0)
		expect(turn?.tasks[0]).toEqual({
			name: 'Failing test',
			text: 'Find out why it fails',
			isStart: true,
			reply: 'Started task "Failing test".',
		})
	})

	test('an API error is not something Bol said', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					asked({ text: 'anything' }),
					{ ...said({ text: 'Failed to authenticate' }), isApiErrorMessage: true },
				],
			}),
		})
		expect(turnsOf({ transcript })[0]?.isError).toBe(true)
	})

	test('a subagent\'s own chatter is left out', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					asked({ text: 'ask an agent' }),
					{ ...said({ text: 'I am the subagent', uuid: 'sub' }), isSidechain: true },
					said({ text: 'The agent says it is fine.' }),
				],
			}),
		})
		expect(lastReply({ transcript })).toBe('The agent says it is fine.')
		expect(transcript.items.filter((item) => item.kind === 'reply')).toHaveLength(1)
	})

	test('the bookkeeping around a conversation is not the conversation', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					{ type: 'session-owner', sessionId: 'x' },
					{ type: 'queue-operation', operation: 'enqueue' },
					{ type: 'attachment', uuid: 'att', attachment: { type: 'hook_success' } },
					{ type: 'user', uuid: 'meta', isMeta: true, message: { role: 'user', content: 'a system note' } },
					asked({ text: 'the only real line' }),
				],
			}),
		})
		expect(transcript.items).toHaveLength(1)
		expect(transcript.items[0]?.kind).toBe('prompt')
	})

	test('a line cut short by a crash costs one line, not the file', () => {
		const transcript = parseTranscript({
			text: `${JSON.stringify(asked({ text: 'still here' }))}\n{"type":"assistant","mess`,
		})
		expect(transcript.items).toHaveLength(1)
	})

	test('the context window is the latest request, cache included', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					{
						type: 'assistant',
						uuid: 'u1',
						message: {
							model: 'claude-opus-5-5',
							role: 'assistant',
							content: [{ type: 'text', text: 'hello' }],
							usage: { input_tokens: 2, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 500 },
						},
					},
				],
			}),
		})
		expect(transcript.contextTokens).toBe(1_502)
	})
})

describe("Bol's own notes beside a request", () => {
	test('the bracketed paragraphs are notes, the rest is what was said', () => {
		expect(splitNotes({ said: '[A background task finished]\n\nwhat did it find' })).toEqual({
			text: 'what did it find',
			notes: ['A background task finished'],
		})
	})

	test('a bracket in the middle of a request stays in it', () => {
		expect(splitNotes({ said: 'rename [draft] to final' })).toEqual({ text: 'rename [draft] to final', notes: [] })
	})

	test('a note travels into the turn it was sent with', () => {
		const transcript = parseTranscript({
			text: lines({ entries: [asked({ text: '[Task "x" finished]\n\nand now' })] }),
		})
		const [turn] = turnsOf({ transcript })
		expect(turn?.prompt).toEqual({ text: 'and now', notes: ['Task "x" finished'] })
	})
})

describe('a step as one phrase', () => {
	test('a command uses the words it was given', () => {
		const label = stepLabel({ tool: 'Bash', input: { description: 'Run the tests', command: 'bun test' } })
		expect(label).toBe('Run the tests')
	})

	test('a file is its name, not its path', () => {
		expect(stepLabel({ tool: 'Write', input: { file_path: 'C:\\x\\y\\hud.ts' } })).toBe('Wrote hud.ts')
	})

	test('a search says what it looked for', () => {
		expect(stepLabel({ tool: 'Grep', input: { pattern: 'TODO' } })).toBe('Searched for “TODO”')
	})

	test('a web page is its host', () => {
		expect(stepLabel({ tool: 'WebFetch', input: { url: 'https://anthropic.com/news/x' } })).toBe('Read anthropic.com')
	})

	test('a tool with nothing to say still has a name', () => {
		expect(stepLabel({ tool: 'mcp__bol__look_at_screen', input: {} })).toBe('Look at screen')
		expect(stepLabel({ tool: 'mcp__github__get_issue', input: { url: 'https://github.com/x/y/issues/7' } })).toBe(
			'github · get_issue · https://github.com/x/y/issues/7',
		)
	})

	test('the home folder is shortened, because it is the same on every row', () => {
		expect(stepLabel({ tool: 'Bash', input: { command: 'cd C:\\Users\\me\\.bol' }, home: 'C:\\Users\\me' })).toBe(
			'Ran cd ~\\.bol',
		)
	})

	test('a server tool reads as its server and its tool', () => {
		expect(displayName({ tool: 'mcp__bol__screenshot' })).toBe('screenshot')
		expect(displayName({ tool: 'Read' })).toBe('Read')
	})
})

describe('what a conversation can be searched by', () => {
	test('everything that was said, and what the work was', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					asked({ text: '[A task finished.]\n\nread the config' }),
					used({ tool: 'Read', input: { file_path: 'C:\\Users\\me\\.bol\\windows.json' } }),
					answered({ text: '{ "isSpeechEnabled": true }' }),
					used({
						tool: 'mcp__bol__start_task',
						input: { name: 'Failing test', brief: 'Find out why' },
						id: 'toolu_2',
					}),
					answered({ id: 'toolu_2', text: 'Started task "Failing test".' }),
					said({ text: 'Speech is on.' }),
				],
			}),
			home: 'C:\\Users\\me',
		})
		const text = searchableText({ transcript })
		expect(text).toContain('read the config')
		expect(text).toContain('A task finished.')
		expect(text).toContain('Speech is on.')
		expect(text).toContain('windows.json')
		expect(text).toContain('Failing test')
		expect(text).toContain('Find out why')
		expect(text).toContain('Started task')
		// A result is the contents of a file: searching it would match every conversation that read one.
		expect(text).not.toContain('isSpeechEnabled')
	})

	test('a carried summary counts, the line about compacting does not', () => {
		const transcript = parseTranscript({
			text: lines({
				entries: [
					{
						type: 'system',
						uuid: 'boundary-1',
						timestamp: '2026-12-02T04:50:00.000Z',
						subtype: 'compact_boundary',
						compactMetadata: { trigger: 'auto' },
					},
					{
						...said({ text: 'We were renaming the capture pipeline.', uuid: 'summary-1' }),
						isCompactSummary: true,
					},
					asked({ text: 'carry on' }),
				],
			}),
		})
		const text = searchableText({ transcript })
		expect(text).toContain('renaming the capture pipeline')
		expect(text).not.toContain('compacted')
	})
})
