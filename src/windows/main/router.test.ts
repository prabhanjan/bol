// The router's table. Every route Bol grows gets another row here, which is the reason the decision is a
// pure function: none of this needs a microphone, a window or a login.
//
//   bun test src/windows

import { describe, expect, test } from 'bun:test'
import {
	matchCommand,
	normalise,
	route,
	type Capture,
	type CommandPhrases,
	type Gates,
	type RouteName,
} from './router'

/** The shipped defaults, so these tests fail if a default is changed without thinking about them. */
const GATES: Gates = { minimumCaptureMs: 300, minimumVoicedMs: 150, minimumRunMs: 120 }

/** A capture that passes every gate, so a test only has to say what it is changing. */
function spoken({ text, ...rest }: { text: string } & Partial<Capture>): Capture {
	return { text, capturedMs: 2_000, voicedMs: 1_400, longestRunMs: 900, startedAs: null, ...rest }
}

const COMMANDS: CommandPhrases[] = [
	{ name: 'open-hosts', say: ['open hosts', 'open hosts file', 'edit the hosts file'] },
	{ name: 'add-task', say: ['add task', 'add a task'] },
	{ name: 'lock', say: ['lock'] },
]

function decide({
	capture,
	defaultRoute = 'ask',
	commands = [],
}: {
	capture: Capture
	defaultRoute?: RouteName
	commands?: CommandPhrases[]
}) {
	return route({ capture, gates: GATES, defaultRoute, commands })
}

describe('nothing was said', () => {
	test('an empty transcript is thrown away', () => {
		expect(decide({ capture: spoken({ text: '' }) }).route).toBe('discard')
	})

	test('so is one that is only punctuation', () => {
		expect(decide({ capture: spoken({ text: '...' }) }).route).toBe('discard')
	})

	test('a capture too short to be speech is thrown away whatever it transcribed to', () => {
		const decision = decide({ capture: spoken({ text: 'open the file', capturedMs: 200 }) })
		expect(decision.route).toBe('discard')
		expect(decision.reason).toBe('too short to be speech')
	})

	test('a long capture with no voice in it is thrown away', () => {
		const decision = decide({ capture: spoken({ text: 'thank you', voicedMs: 40, longestRunMs: 40 }) })
		expect(decision.route).toBe('discard')
		expect(decision.reason).toBe('no voice in the capture')
	})

	test('a burst too brief to be a word is thrown away', () => {
		const decision = decide({ capture: spoken({ text: 'hey', voicedMs: 300, longestRunMs: 30 }) })
		expect(decision.route).toBe('discard')
		expect(decision.reason).toBe('a noise, not a word')
	})

	test("the recognizer's own marker for silence is thrown away", () => {
		for (const text of ['[BLANK_AUDIO]', '(silence)', '<no speech>']) {
			expect(decide({ capture: spoken({ text }) }).route).toBe('discard')
		}
	})
})

describe('filler words', () => {
	test('a filler on almost no voice is the recognizer guessing', () => {
		const decision = decide({ capture: spoken({ text: 'Thank you.', voicedMs: 300, longestRunMs: 200 }) })
		expect(decision.route).toBe('discard')
		expect(decision.reason).toBe('a filler word on almost no voice')
	})

	test('"Mhm." on 400 ms of voice does not become a Claude turn', () => {
		// It did once, from a real capture: the meter counted a quiet room as 1.8 s of speech, so the
		// filler rule never got a look in. See the matching case in voice-activity.test.ts.
		const capture = spoken({ text: 'Mhm.', capturedMs: 3_784, voicedMs: 400, longestRunMs: 400 })
		expect(decide({ capture }).route).toBe('discard')
	})

	test('but the same words with real speech behind them are kept', () => {
		expect(decide({ capture: spoken({ text: 'Thank you.', voicedMs: 900 }) }).route).toBe('ask')
	})

	test('one short word dictated on purpose survives every gate', () => {
		// The gates exist to drop what nobody said. Dropping a word somebody did say is the worse failure,
		// so "no" at about 200 ms of voice has to get through: a cough is 50 to 100 ms.
		const capture = spoken({ text: 'No.', capturedMs: 700, voicedMs: 200, longestRunMs: 200 })
		expect(decide({ capture, defaultRoute: 'dictate' }).route).toBe('dictate')
	})

	test('a short answer is never filler, however little was said', () => {
		// Throwing one of these away would be worse than letting a cough through.
		for (const text of ['Yes.', 'No.', 'Okay.', 'Stop.']) {
			const decision = decide({ capture: spoken({ text, voicedMs: 300, longestRunMs: 200 }) })
			expect(decision.route).toBe('ask')
		}
	})

	test('a filler at the start of a real sentence is not a filler', () => {
		const capture = spoken({ text: 'um open the hosts file', voicedMs: 300, longestRunMs: 200 })
		expect(decide({ capture }).route).toBe('ask')
	})
})

describe('choosing a route', () => {
	test('the bar takes the default route', () => {
		expect(decide({ capture: spoken({ text: 'what is on my calendar' }) }).route).toBe('ask')
	})

	test('the default is a setting, not a constant', () => {
		const capture = spoken({ text: 'what is on my calendar' })
		expect(decide({ capture, defaultRoute: 'dictate' }).route).toBe('dictate')
	})

	test('a capture started for a route goes there', () => {
		const decision = decide({ capture: spoken({ text: 'dear Sam', startedAs: 'dictate' }) })
		expect(decision.route).toBe('dictate')
		expect(decision.reason).toBe('what this capture was started for')
	})

	test('the gates come first: a route it was started for cannot rescue silence', () => {
		const capture = spoken({ text: '', startedAs: 'dictate' })
		expect(decide({ capture }).route).toBe('discard')
	})

	test('the text a route receives is trimmed but otherwise untouched', () => {
		const decision = decide({ capture: spoken({ text: '  Dear Sam, as discussed.  ' }) })
		expect(decision.text).toBe('Dear Sam, as discussed.')
	})

	test('every decision says why', () => {
		expect(decide({ capture: spoken({ text: 'hello' }) }).reason).not.toBe('')
	})
})

describe('spoken commands', () => {
	const match = ({ text }: { text: string }) => matchCommand({ text, commands: COMMANDS })

	test('a phrase at the start is a command', () => {
		expect(match({ text: 'Open hosts.' })?.name).toBe('open-hosts')
	})

	test('a phrase in the middle is not', () => {
		// Otherwise dictating a sentence about a command would run it.
		expect(match({ text: 'I was going to open hosts but it needs admin' })).toBe(null)
	})

	test('the longest phrase that fits wins', () => {
		expect(match({ text: 'edit the hosts file' })?.phrase).toBe('edit the hosts file')
		expect(match({ text: 'open hosts file now' })?.phrase).toBe('open hosts file')
	})

	test('the rest of the sentence is the argument, in the words it was said in', () => {
		const matched = match({ text: 'Add task Buy milk at Tesco' })
		expect(matched?.name).toBe('add-task')
		// Not "buy milk at tesco": a task title keeps its capitals.
		expect(matched?.argument).toBe('Buy milk at Tesco')
	})

	test('no argument is an empty one, not a missing command', () => {
		expect(match({ text: 'open hosts' })).toMatchObject({ name: 'open-hosts', argument: '' })
	})

	test('a misheard long phrase still matches', () => {
		// What the recognizer actually hands back on a different day.
		expect(match({ text: 'open host file' })?.name).toBe('open-hosts')
	})

	test('a short phrase has to be exact', () => {
		// "lock" is four characters: one edit of slack would make "look", "log" and "rock" all lock the PC.
		expect(match({ text: 'lock' })?.name).toBe('lock')
		for (const text of ['look at this', 'log the output', 'rock on']) {
			expect(match({ text })).toBe(null)
		}
	})

	test('punctuation and capitals in the phrase do not matter', () => {
		expect(match({ text: '  OPEN, HOSTS!  ' })?.name).toBe('open-hosts')
	})

	test('no commands configured means nothing matches', () => {
		expect(matchCommand({ text: 'open hosts', commands: [] })).toBe(null)
	})

	test('a command beats the default route and carries its argument', () => {
		const decision = decide({ capture: spoken({ text: 'add task call the bank' }), commands: COMMANDS })
		expect(decision.route).toBe('command')
		expect(decision.command).toBe('add-task')
		expect(decision.argument).toBe('call the bank')
		expect(decision.reason).toBe('the phrase "add task"')
	})

	test('a command still beats dictation as the default', () => {
		// The bar dictates by default now, which must not quietly turn every command into typed words.
		const capture = spoken({ text: 'open hosts' })
		expect(decide({ capture, commands: COMMANDS, defaultRoute: 'dictate' }).route).toBe('command')
	})

	test('a capture started for dictation is never a command', () => {
		// You have to be able to dictate the words "open hosts file" into a document.
		const capture = spoken({ text: 'open hosts file', startedAs: 'dictate' })
		expect(decide({ capture, commands: COMMANDS }).route).toBe('dictate')
	})

	test('a route chosen by hand beats a command phrase', () => {
		// Having said where these words go, "open hosts" is two words you said, not a command you ran.
		const capture = spoken({ text: 'open hosts', chosenAs: 'dictate' })
		expect(decide({ capture, commands: COMMANDS }).route).toBe('dictate')
	})

	test('the tick is a chosen route like any other', () => {
		// Copy is a decision, so a command phrase in the words is just words.
		const capture = spoken({ text: 'open hosts', chosenAs: 'copy' })
		expect(decide({ capture, commands: COMMANDS }).route).toBe('copy')
	})

	test('a route chosen by hand beats the default', () => {
		const capture = spoken({ text: 'what is on my calendar', chosenAs: 'ask' })
		expect(decide({ capture, defaultRoute: 'dictate' }).route).toBe('ask')
	})

	test('the Memory button is a chosen route, and the words reach it as they were said', () => {
		// The shaping happens after the router, in memory.ts: what goes down on paper is a model's job and
		// what route this capture took is not.
		const capture = spoken({ text: 'I always want the installer signed before it ships.', chosenAs: 'memory' })
		const decision = decide({ capture })
		expect(decision.route).toBe('memory')
		expect(decision.text).toBe('I always want the installer signed before it ships.')
		expect(decision.reason).toBe('you chose where it goes')
	})

	test('Memory beats a command phrase in the same words', () => {
		// "Remember to add a task for the installer" is something to write down, not the add-task command.
		const capture = spoken({ text: 'add a task for the installer', chosenAs: 'memory' })
		expect(decide({ capture, commands: COMMANDS }).route).toBe('memory')
	})

	test('a route chosen by hand still loses to the gates', () => {
		// Choosing where a cough goes does not make it worth sending anywhere.
		const capture = spoken({ text: 'hm', chosenAs: 'ask', voicedMs: 60, longestRunMs: 60 })
		expect(decide({ capture }).route).toBe('discard')
	})

	test('the gates still come first', () => {
		const capture = spoken({ text: 'open hosts', voicedMs: 20, longestRunMs: 20 })
		expect(decide({ capture, commands: COMMANDS }).route).toBe('discard')
	})
})

describe('a typed request', () => {
	const typed = ({ text }: { text: string }): Capture => ({
		text,
		capturedMs: 0,
		voicedMs: 0,
		longestRunMs: 0,
		startedAs: null,
		isTyped: true,
	})

	test('skips the audio gates, because there is no audio', () => {
		expect(decide({ capture: typed({ text: 'what is on my screen?' }) }).route).toBe('ask')
	})

	test('is never filler: you typed it, so you meant it', () => {
		expect(decide({ capture: typed({ text: 'thank you' }) }).route).toBe('ask')
	})

	test('still runs a command', () => {
		// Which is what makes `--say "open hosts"` work, and what makes this testable without a microphone.
		expect(decide({ capture: typed({ text: 'open hosts' }), commands: COMMANDS }).command).toBe('open-hosts')
	})

	test('but an empty one is still nothing', () => {
		expect(decide({ capture: typed({ text: '   ' }) }).route).toBe('discard')
	})
})

describe('normalise', () => {
	test('lowercases, drops punctuation and collapses spaces', () => {
		expect(normalise({ text: '  Open   the HOSTS file!! ' })).toBe('open the hosts file')
	})

	test('keeps apostrophes, so a contraction stays one word', () => {
		expect(normalise({ text: "Don't open it" })).toBe("don't open it")
	})

	test('keeps digits and letters from any script', () => {
		expect(normalise({ text: 'Open port 8080, bitte schön' })).toBe('open port 8080 bitte schön')
	})
})
