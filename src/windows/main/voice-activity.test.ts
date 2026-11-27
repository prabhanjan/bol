// The four cases the noise floor has to survive: a silent room, a sentence with pauses, a sentence with
// none, and a click. Any of them read wrongly means either a cough becomes a request or a real sentence is
// thrown away, so they are worth having in writing.
//
//   bun test src/windows

import { describe, expect, test } from 'bun:test'
import { VoiceActivity, measureSpeech, smooth, type Frame } from './voice-activity'

/** Frames of a given loudness, the length the capture worklet produces (8 ms at 16 kHz). */
function frames({ rms, ms }: { rms: number; ms: number }): Frame[] {
	return Array.from({ length: Math.round(ms / 8) }, () => ({ rms, ms: 8 }))
}

/** Smoothing can move the edge of a sound by up to one window, so durations are compared loosely. */
function expectMs(actual: number, expected: number) {
	expect(actual).toBeGreaterThanOrEqual(expected - 64)
	expect(actual).toBeLessThanOrEqual(expected + 64)
}

describe('measureSpeech', () => {
	test('a silent room holds no speech', () => {
		// Automatic gain lifts the hiss, so "silence" is nowhere near zero.
		const speech = measureSpeech({ frames: frames({ rms: 0.003, ms: 2_000 }) })
		expect(speech.capturedMs).toBe(2_000)
		expect(speech.voicedMs).toBe(0)
	})

	test('a noisy room still holds no speech', () => {
		// The level that caught half a second of nothing before the frames were smoothed: noise at 8 ms
		// swings wide enough that single frames clear the floor three times over.
		const noisy = Array.from({ length: 250 }, (_unused, at) => ({
			rms: at % 7 === 0 ? 0.011 : at % 3 === 0 ? 0.006 : 0.003,
			ms: 8,
		}))
		expect(measureSpeech({ frames: noisy }).voicedMs).toBe(0)
	})

	test('a room that carries a short grunt is mostly room', () => {
		// Replayed from a real capture: floor 0.0001, the body of the room 0.005 to 0.019, and 400 ms of
		// "mhm" at 0.21. Before the threshold followed the loud end, this read as 1.8 s of speech, the
		// filler rule never fired, and "Mhm." cost a Claude turn.
		const speech = measureSpeech({
			frames: [
				...frames({ rms: 0.0001, ms: 600 }),
				...frames({ rms: 0.005, ms: 1_600 }),
				...frames({ rms: 0.019, ms: 1_200 }),
				...frames({ rms: 0.21, ms: 400 }),
			],
		})
		expectMs(speech.voicedMs, 400)
		expect(speech.threshold).toBeGreaterThan(0.019)
	})

	test('a sentence with pauses in it is speech', () => {
		const speech = measureSpeech({
			frames: [
				...frames({ rms: 0.004, ms: 300 }),
				...frames({ rms: 0.12, ms: 1_200 }),
				...frames({ rms: 0.004, ms: 300 }),
			],
		})
		expectMs(speech.voicedMs, 1_200)
		expectMs(speech.longestRunMs, 1_200)
	})

	test('a sentence with no pauses does not hide its own floor', () => {
		// The quiet fifth of these windows is still speech, which is why the floor has a ceiling.
		const speech = measureSpeech({ frames: frames({ rms: 0.1, ms: 1_600 }) })
		expectMs(speech.voicedMs, 1_600)
	})

	test('a click is loud but it is not a word', () => {
		const speech = measureSpeech({
			frames: [...frames({ rms: 0.003, ms: 1_000 }), ...frames({ rms: 0.4, ms: 16 })],
		})
		expect(speech.voicedMs).toBeGreaterThan(0)
		expect(speech.voicedMs).toBeLessThan(100)
		expect(speech.longestRunMs).toBeLessThan(100)
	})

	test('a dip between syllables does not break the run', () => {
		const speech = measureSpeech({
			frames: [
				...frames({ rms: 0.12, ms: 200 }),
				...frames({ rms: 0.004, ms: 40 }),
				...frames({ rms: 0.12, ms: 200 }),
			],
		})
		expectMs(speech.voicedMs, 400)
		// One run of 440 ms, not two of 200.
		expectMs(speech.longestRunMs, 440)
	})

	test('a real pause does break it', () => {
		const speech = measureSpeech({
			frames: [
				...frames({ rms: 0.12, ms: 200 }),
				...frames({ rms: 0.004, ms: 500 }),
				...frames({ rms: 0.12, ms: 200 }),
			],
		})
		expectMs(speech.longestRunMs, 200)
	})

	test('nothing captured at all is not an error', () => {
		const speech = measureSpeech({ frames: [] })
		expect(speech).toMatchObject({ capturedMs: 0, voicedMs: 0, longestRunMs: 0 })
	})
})

describe('smooth', () => {
	test('keeps every millisecond that was captured', () => {
		const captured = frames({ rms: 0.05, ms: 1_003 })
		const total = (windows: Frame[]) => windows.reduce((sum, frame) => sum + frame.ms, 0)
		expect(total(smooth({ frames: captured }))).toBe(total(captured))
	})

	test('a window holds the energy across it, not the loudest frame in it', () => {
		const [window] = smooth({
			frames: [
				{ rms: 0, ms: 8 },
				{ rms: 0, ms: 8 },
				{ rms: 0, ms: 8 },
				{ rms: 0.2, ms: 8 },
			],
		})
		// Root mean square of three zeroes and a 0.2 is 0.1, not 0.2.
		expect(window!.rms).toBeCloseTo(0.1, 3)
	})
})

describe('VoiceActivity', () => {
	/** A square wave, whose RMS is its own amplitude, so the arithmetic here is obvious. */
	function pcm({ rms, ms }: { rms: number; ms: number }): Buffer {
		const samples = Math.round((ms / 1_000) * 16_000)
		const buffer = Buffer.alloc(samples * 2)
		for (let at = 0; at < samples; at++) {
			buffer.writeInt16LE(Math.round((at % 2 === 0 ? rms : -rms) * 0x7fff), at * 2)
		}
		return buffer
	}

	test('reads the level off real PCM frames', () => {
		const activity = new VoiceActivity()
		for (let frame = 0; frame < 40; frame++) activity.push({ pcm: pcm({ rms: 0.003, ms: 8 }) })
		for (let frame = 0; frame < 100; frame++) activity.push({ pcm: pcm({ rms: 0.15, ms: 8 }) })
		const speech = activity.measure()
		expect(speech.capturedMs).toBe(1_120)
		expectMs(speech.voicedMs, 800)
	})

	test('an empty buffer is ignored rather than counted as a frame', () => {
		const activity = new VoiceActivity()
		activity.push({ pcm: Buffer.alloc(0) })
		expect(activity.measure().capturedMs).toBe(0)
	})
})
