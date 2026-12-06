import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { findVox, isEnglishEnough, readFrames, spawnArgs, voiceLabel } from './vox'
import { speakable } from './speakable'

/** One frame as the tool writes it: magic, two lengths, the header as JSON, then the audio. */
function frame({ header, audio = Buffer.alloc(0) }: { header: unknown; audio?: Buffer }): Buffer {
	const head = Buffer.from(JSON.stringify(header), 'utf8')
	const prefix = Buffer.alloc(12)
	prefix.write('VOX1', 0, 'ascii')
	prefix.writeUInt32BE(head.length, 4)
	prefix.writeUInt32BE(audio.length, 8)
	return Buffer.concat([prefix, head, audio])
}

const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04])

describe('reading the frames', () => {
	test('reads a whole frame and keeps nothing back', () => {
		const { frames, rest, isLost } = readFrames({ buffer: frame({ header: { id: 1 }, audio: pcm }) })
		expect(isLost).toBe(false)
		expect(rest.length).toBe(0)
		expect(frames).toHaveLength(1)
		expect(frames[0]?.header).toEqual({ id: 1 })
		expect(frames[0]?.audio.equals(pcm)).toBe(true)
	})

	test('reads several frames out of one chunk, in order', () => {
		const buffer = Buffer.concat([
			frame({ header: { id: 7, piece: 0 }, audio: pcm }),
			frame({ header: { id: 7, piece: 1 }, audio: pcm }),
			frame({ header: { id: 7, done: true } }),
		])
		const { frames, rest } = readFrames({ buffer })
		expect(frames.map((one) => one.header['piece'])).toEqual([0, 1, undefined])
		expect(frames[2]?.header['done']).toBe(true)
		expect(rest.length).toBe(0)
	})

	// The whole point of the leftover: audio arrives in whatever sizes the pipe chooses.
	test('holds a part-arrived frame back until the rest of it comes', () => {
		const whole = frame({ header: { id: 2 }, audio: pcm })
		for (const cut of [4, 11, 12, whole.length - 1]) {
			const first = readFrames({ buffer: whole.subarray(0, cut) })
			expect(first.frames).toHaveLength(0)
			expect(first.isLost).toBe(false)
			expect(first.rest.length).toBe(cut)
			const second = readFrames({ buffer: Buffer.concat([first.rest, whole.subarray(cut)]) })
			expect(second.frames).toHaveLength(1)
			expect(second.frames[0]?.audio.equals(pcm)).toBe(true)
		}
	})

	test('keeps the frames it had when the stream stops being frames', () => {
		const buffer = Buffer.concat([frame({ header: { id: 1 }, audio: pcm }), Buffer.from('not a frame at all')])
		const { frames, isLost } = readFrames({ buffer })
		expect(frames).toHaveLength(1)
		expect(isLost).toBe(true)
	})

	test('skips a frame whose header is not JSON without losing the next one', () => {
		const broken = Buffer.from('{ this is not json', 'utf8')
		const prefix = Buffer.alloc(12)
		prefix.write('VOX1', 0, 'ascii')
		prefix.writeUInt32BE(broken.length, 4)
		prefix.writeUInt32BE(0, 8)
		const { frames, isLost } = readFrames({
			buffer: Buffer.concat([prefix, broken, frame({ header: { id: 9 } })]),
		})
		expect(isLost).toBe(false)
		expect(frames).toHaveLength(1)
		expect(frames[0]?.header).toEqual({ id: 9 })
	})
})

describe('whether vox should say it', () => {
	test('takes English, and English with punctuation, numbers and paths', () => {
		expect(isEnglishEnough({ text: 'The answer is four.' })).toBe(true)
		expect(isEnglishEnough({ text: 'Saved to C:\Users\you\.bol\notes.md (1.2 kB).' })).toBe(true)
	})

	test('leaves another script to the Windows voices', () => {
		expect(isEnglishEnough({ text: 'नमस्ते, आप कैसे हैं?' })).toBe(false)
		expect(isEnglishEnough({ text: '这是一个测试。' })).toBe(false)
	})

	// A word or a name is not another language; a sentence in one is.
	test('allows a borrowed word but not a borrowed sentence', () => {
		expect(isEnglishEnough({ text: 'The file is named 日本 and nothing else about this sentence is.' })).toBe(true)
		expect(isEnglishEnough({ text: 'ok 这是一个很长的中文句子用来测试' })).toBe(false)
	})

	test('says yes to text with no letters in it, rather than guessing', () => {
		expect(isEnglishEnough({ text: '42 + 17 = 59' })).toBe(true)
		expect(isEnglishEnough({ text: '' })).toBe(true)
	})

	test('accents and other Latin languages still count as Latin', () => {
		expect(isEnglishEnough({ text: 'Café, naïve, Straße.' })).toBe(true)
	})
})

describe('finding vox', () => {
	test('uses the configured path when it is there', () => {
		const real = join(import.meta.dir, 'vox.ts')
		expect(findVox({ configured: real })).toBe(real)
	})

	test('a configured path that is not there is not quietly replaced by a search', () => {
		expect(findVox({ configured: join(import.meta.dir, 'no-such-vox.exe') })).toBeNull()
	})

	test('an empty setting means look for it', () => {
		// Whether this PC has vox is not the test's business: only that an empty setting is a search,
		// which is either a path that exists or null.
		for (const configured of [null, '', '   ']) {
			const found = findVox({ configured })
			expect(found == null || found.length > 0).toBe(true)
		}
	})
})

describe('what a voice is given to say', () => {
	test('markdown comes out before either voice sees it', () => {
		expect(speakable({ text: '**Done.** Saved to `notes.md`.' })).toBe('Done. Saved to notes.md.')
		expect(speakable({ text: '## Heading\n- one\n- two' })).toBe('Heading\none\ntwo')
		expect(speakable({ text: 'See [the notes](https://example.com/notes).' })).toBe('See the notes.')
	})

	test('a code block is not read out', () => {
		expect(speakable({ text: 'Try this:\n```ts\nconst x = 1\n```' })).toBe('Try this:')
	})
})

describe('how it is spawned', () => {
	test('an executable is run as itself', () => {
		const spawned = spawnArgs({ executable: 'C:\Apps\vox\release\vox\vox.exe' })
		expect(spawned.file).toBe('C:\Apps\vox\release\vox\vox.exe')
		expect(spawned.args).toEqual(['--serve'])
		expect(spawned.isVerbatim).toBe(false)
	})

	// Node refuses to spawn a `.cmd` directly, and the tool's installer puts exactly that on PATH.
	test('a shim is run through the command interpreter', () => {
		for (const shim of ['C:\Users\you\.local\bin\vox.cmd', 'C:\Users\you\.local\bin\vox.CMD', 'C:\t\vox.bat']) {
			const spawned = spawnArgs({ executable: shim })
			expect(spawned.file.toLowerCase()).toContain('cmd')
			expect(spawned.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
			expect(spawned.isVerbatim).toBe(true)
			// One outer pair of quotes around the whole command, which is what `/s` expects.
			expect(spawned.args[3]).toBe(`""${shim}" --serve"`)
		}
	})

	test('a path with a space in it survives', () => {
		const spawned = spawnArgs({ executable: 'C:\Program Files\vox\vox.cmd' })
		expect(spawned.args[3]).toBe('""C:\Program Files\vox\vox.cmd" --serve"')
	})
})

describe('what the tray says about the voice', () => {
	// The Windows voices have no child, so whatever a leftover state says about one is beside the point.
	test('the Windows voices are named whatever the child was doing', () => {
		for (const state of ['loaded', 'loading', 'stopped'] as const) {
			expect(voiceLabel({ engine: 'windows', state })).toBe('Voice: Windows voices')
		}
	})

	test('vox is named by what its child is doing', () => {
		expect(voiceLabel({ engine: 'vox', state: 'loaded' })).toBe('Voice: vox loaded')
		expect(voiceLabel({ engine: 'vox', state: 'loading' })).toBe('Voice: vox starting…')
		expect(voiceLabel({ engine: 'vox', state: 'stopped' })).toBe('Voice: vox not started')
	})
})
