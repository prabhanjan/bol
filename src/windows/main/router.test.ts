// The router's table. Every route Bol grows gets another row here, which is the reason the decision is a
// pure function: none of this needs a microphone, a window or a login.
//
//   bun test src/windows

import { describe, expect, test } from 'bun:test'
import { normalise, route, type Capture, type Gates, type RouteName } from './router'

/** The shipped defaults, so these tests fail if a default is changed without thinking about them. */
const GATES: Gates = { minimumCaptureMs: 300, minimumVoicedMs: 150, minimumRunMs: 120 }

/** A capture that passes every gate, so a test only has to say what it is changing. */
function spoken({ text, ...rest }: { text: string } & Partial<Capture>): Capture {
	return { text, capturedMs: 2_000, voicedMs: 1_400, longestRunMs: 900, startedAs: null, ...rest }
}

function decide({ capture, defaultRoute = 'ask' }: { capture: Capture; defaultRoute?: RouteName }) {
	return route({ capture, gates: GATES, defaultRoute })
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
