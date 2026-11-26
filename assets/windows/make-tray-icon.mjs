// Renders Bol's tray icon: three white bars, a voice level, on transparency. The Mac app renders its icon
// at build time too (assets/make-icon.swift); this keeps the Windows host free of a checked-in binary.
//
//   node assets/windows/make-tray-icon.mjs assets/windows/tray.png

import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

const SIZE = 32
const BARS = [
	{ x: 6, width: 5, height: 12 },
	{ x: 13, width: 5, height: 24 },
	{ x: 20, width: 5, height: 17 },
]

const pixels = Buffer.alloc(SIZE * SIZE * 4) // transparent

function fill({ x, y, width, height }) {
	for (let row = y; row < y + height; row++) {
		for (let column = x; column < x + width; column++) {
			if (row < 0 || row >= SIZE || column < 0 || column >= SIZE) continue
			const offset = (row * SIZE + column) * 4
			pixels[offset] = 255
			pixels[offset + 1] = 255
			pixels[offset + 2] = 255
			pixels[offset + 3] = 255
		}
	}
}

for (const bar of BARS) {
	const y = Math.round((SIZE - bar.height) / 2)
	fill({ x: bar.x, y, width: bar.width, height: bar.height })
	// Rounded ends: shave the corner pixels.
	for (const edge of [y, y + bar.height - 1]) {
		for (const column of [bar.x, bar.x + bar.width - 1]) {
			const offset = (edge * SIZE + column) * 4
			pixels[offset + 3] = 0
		}
	}
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
	return c >>> 0
})

function crc32({ buffer }) {
	let c = 0xffffffff
	for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
	return (c ^ 0xffffffff) >>> 0
}

function chunk({ type, body }) {
	const length = Buffer.alloc(4)
	length.writeUInt32BE(body.length)
	const typed = Buffer.concat([Buffer.from(type, 'ascii'), body])
	const crc = Buffer.alloc(4)
	crc.writeUInt32BE(crc32({ buffer: typed }))
	return Buffer.concat([length, typed, crc])
}

const header = Buffer.alloc(13)
header.writeUInt32BE(SIZE, 0)
header.writeUInt32BE(SIZE, 4)
header[8] = 8 // bit depth
header[9] = 6 // RGBA
const scanlines = Buffer.concat(
	Array.from({ length: SIZE }, (_, row) =>
		Buffer.concat([Buffer.from([0]), pixels.subarray(row * SIZE * 4, (row + 1) * SIZE * 4)]),
	),
)
const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	chunk({ type: 'IHDR', body: header }),
	chunk({ type: 'IDAT', body: deflateSync(scanlines, { level: 9 }) }),
	chunk({ type: 'IEND', body: Buffer.alloc(0) }),
])

const out = process.argv[2] ?? 'assets/windows/tray.png'
writeFileSync(out, png)
console.log(`wrote ${out} (${png.length} bytes, ${SIZE}x${SIZE})`)
