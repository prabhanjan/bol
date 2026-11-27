// Did anyone actually say anything? The capture worklet hands over 8 ms of 16-bit mono PCM at a time
// (src/windows/renderer/pcm-worklet.js) and this measures how much of it held speech, so a stray trigger
// or a cough can be thrown away before it becomes a request.
//
// Nothing is decided frame by frame, because the verdict is only needed once the capture is over. Every
// frame's loudness is kept and the room's own noise floor is read off the quiet fifth of them. That is what
// makes this work with the microphone's automatic gain switched on, which lifts the hiss of a silent room
// until any fixed threshold is meaningless.

/** The capture runs at this rate, so a frame's length follows from how many samples it holds. */
const SAMPLE_RATE = 16_000
/** A frame is speech when it stands this far above the room's floor. */
const SNR = 3
/** The floor is never taken as quieter than this: the hiss of a silent room is not speech. */
const QUIETEST = 0.006
/** Nor as louder than this, or an utterance with no pauses in it would hide its own floor. */
const LOUDEST = 0.04
/**
 * Nor as quieter than this share of the loudest of the capture. The floor on its own is not enough: a
 * microphone with automatic gain can sit at almost nothing between sounds and still carry a room at
 * several times the absolute floor above, and then half of that room reads as speech. Measured on this
 * machine, a room with no one talking in it ran a floor of 0.0001 and a body of 0.005 to 0.019, against
 * 0.21 for a voice -- so what separates the two is distance from the loud end, not from the quiet one.
 */
const BELOW_PEAK = 0.15
/** Where in the frames, ordered by loudness, the room ends and the voice begins. */
const FLOOR_AT = 0.2
/** A run of speech survives a gap this short, because ordinary speech dips between syllables. */
const GAP_MS = 60
/**
 * A frame on its own is too short to judge. Room noise at 8 ms swings wide enough that some frames clear
 * three times the floor on their own, which read as half a second of speech in a silent room when this was
 * first measured. Speech energy is read over about this much instead, which flattens the noise without
 * flattening the voice.
 */
const WINDOW_MS = 32
/** Two minutes of frames: longer than any utterance, and bounded so a stuck capture cannot grow. */
const MAX_FRAMES = 15_000

export type Frame = { rms: number; ms: number }

/**
 * How loud the capture was across its quiet and its loud end. Speech has a wide spread between them;
 * a room with a fan in it has a narrow one at whatever level the room happens to sit. It is in the capture
 * log because a gate can only be set from numbers somebody has actually seen.
 */
export type Levels = { p5: number; p20: number; p50: number; p80: number; p95: number; max: number }

export type Speech = {
	/** How long the capture ran. */
	capturedMs: number
	/** How much of it stood above the room. */
	voicedMs: number
	/** The longest unbroken stretch of it. Speech comes in runs; a click does not. */
	longestRunMs: number
	/** The level a window had to beat, kept for the log when a capture is thrown away. */
	threshold: number
	levels: Levels
}

const NO_LEVELS: Levels = { p5: 0, p20: 0, p50: 0, p80: 0, p95: 0, max: 0 }

/** A capture that never received any audio at all. */
export const NO_SPEECH: Speech = {
	capturedMs: 0,
	voicedMs: 0,
	longestRunMs: 0,
	threshold: QUIETEST,
	levels: NO_LEVELS,
}

/** The level at the given point of the distribution, from windows already ordered by loudness. */
function at({ sorted, point }: { sorted: Frame[]; point: number }): number {
	return sorted[Math.floor((sorted.length - 1) * point)]!.rms
}

/** Frames gathered into windows long enough to judge, each window's level being the energy across it. */
export function smooth({ frames }: { frames: Frame[] }): Frame[] {
	const windows: Frame[] = []
	let ms = 0
	let energy = 0
	for (const frame of frames) {
		energy += frame.rms * frame.rms * frame.ms
		ms += frame.ms
		if (ms >= WINDOW_MS) {
			windows.push({ rms: Math.sqrt(energy / ms), ms })
			ms = 0
			energy = 0
		}
	}
	if (ms > 0) windows.push({ rms: Math.sqrt(energy / ms), ms })
	return windows
}

/** The whole measurement, as a function of the frames alone, so it can be tested without a microphone. */
export function measureSpeech({ frames: captured }: { frames: Frame[] }): Speech {
	const frames = smooth({ frames: captured })
	const capturedMs = frames.reduce((total, frame) => total + frame.ms, 0)
	if (frames.length === 0) return NO_SPEECH
	const sorted = [...frames].sort((one, two) => one.rms - two.rms)
	const levels: Levels = {
		p5: at({ sorted, point: 0.05 }),
		p20: at({ sorted, point: 0.2 }),
		p50: at({ sorted, point: 0.5 }),
		p80: at({ sorted, point: 0.8 }),
		p95: at({ sorted, point: 0.95 }),
		max: at({ sorted, point: 1 }),
	}
	const floor = at({ sorted, point: FLOOR_AT })
	const threshold = Math.min(Math.max(floor * SNR, levels.p95 * BELOW_PEAK, QUIETEST), LOUDEST)
	let voicedMs = 0
	let runMs = 0
	let gapMs = 0
	let longestRunMs = 0
	for (const frame of frames) {
		if (frame.rms > threshold) {
			voicedMs += frame.ms
			// A tolerated gap belongs to the run it sits inside -- a word is one run, dips and all -- but
			// not to a run that has not started yet, or the silence before a click would be credited to it.
			runMs += frame.ms + (runMs > 0 ? gapMs : 0)
			gapMs = 0
			longestRunMs = Math.max(longestRunMs, runMs)
		} else {
			gapMs += frame.ms
			if (gapMs > GAP_MS) {
				runMs = 0
				gapMs = 0
			}
		}
	}
	return { capturedMs, voicedMs, longestRunMs, threshold, levels }
}

/** One capture's worth of frames, fed from wherever the PCM arrives. */
export class VoiceActivity {
	private frames: Frame[] = []

	push({ pcm }: { pcm: Buffer }) {
		const samples = Math.floor(pcm.length / 2)
		if (samples === 0 || this.frames.length >= MAX_FRAMES) return
		let sum = 0
		for (let at = 0; at < samples; at++) {
			const sample = pcm.readInt16LE(at * 2) / 0x8000
			sum += sample * sample
		}
		this.frames.push({ rms: Math.sqrt(sum / samples), ms: (samples / SAMPLE_RATE) * 1_000 })
	}

	measure(): Speech {
		return measureSpeech({ frames: this.frames })
	}
}
