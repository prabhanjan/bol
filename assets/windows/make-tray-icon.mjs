// Renders Bol's two Windows icons: the tray icon (three white bars, a voice level, on transparency) and
// the app icon the same bars get on a dark plate, for the exe, the taskbar and Explorer. The Mac app
// renders its icon at build time too (assets/make-icon.swift); this keeps the Windows host free of a
// checked-in binary.
//
//   node assets/windows/make-tray-icon.mjs assets/windows/tray.png assets/windows/icon.png
//
// The tray icon stays 32px, white, hard-edged and transparent: it sits in the notification area at one
// size, on a dark strip, and anti-aliasing it only makes it muddy. The app icon is the same geometry at
// 256 -- what electron-builder needs to cut an .ico -- but on the bar's own surface colour, because an
// icon of white-on-nothing disappears against Explorer's white background.

import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

/** The bars, on a 32-unit grid. Every other size scales from this, so the two icons cannot drift apart. */
const GRID = 32
const BARS = [
	{ x: 6, width: 5, height: 12 },
	{ x: 13, width: 5, height: 24 },
	{ x: 20, width: 5, height: 17 },
]

// Straight from hud.html, so the icon and the bar are the same object: --surface, --text, --accent.
const SURFACE = { red: 22, green: 22, blue: 26 }
const TEXT = { red: 255, green: 255, blue: 255, alpha: 245 }
const ACCENT = { red: 217, green: 119, blue: 87, alpha: 255 }

// The tray icon ───────────────────────────────────────────────────────────────

/** 32px, white, transparent, corner pixels shaved off the bar ends. Unchanged, and meant to stay so. */
function trayPixels() {
	const pixels = Buffer.alloc(GRID * GRID * 4) // transparent
	const fill = ({ x, y, width, height }) => {
		for (let row = y; row < y + height; row++) {
			for (let column = x; column < x + width; column++) {
				if (row < 0 || row >= GRID || column < 0 || column >= GRID) continue
				const offset = (row * GRID + column) * 4
				pixels[offset] = 255
				pixels[offset + 1] = 255
				pixels[offset + 2] = 255
				pixels[offset + 3] = 255
			}
		}
	}
	for (const bar of BARS) {
		const y = Math.round((GRID - bar.height) / 2)
		fill({ x: bar.x, y, width: bar.width, height: bar.height })
		// Rounded ends: shave the corner pixels.
		for (const edge of [y, y + bar.height - 1]) {
			for (const column of [bar.x, bar.x + bar.width - 1]) {
				const offset = (edge * GRID + column) * 4
				pixels[offset + 3] = 0
			}
		}
	}
	return pixels
}

// The app icon ────────────────────────────────────────────────────────────────

/** How much of one pixel a rounded rectangle covers, 0 to 1, sampled on a 4x4 sub-grid. */
function coverage({ column, row, x, y, width, height, radius }) {
	const STEPS = 4
	let inside = 0
	for (let sy = 0; sy < STEPS; sy++) {
		for (let sx = 0; sx < STEPS; sx++) {
			const px = column + (sx + 0.5) / STEPS
			const py = row + (sy + 0.5) / STEPS
			if (px < x || px > x + width || py < y || py > y + height) continue
			// Clamp into the inner rectangle: the distance to that is the distance to the rounded shape.
			const nearX = Math.min(Math.max(px, x + radius), x + width - radius)
			const nearY = Math.min(Math.max(py, y + radius), y + height - radius)
			const dx = px - nearX
			const dy = py - nearY
			if (dx * dx + dy * dy <= radius * radius) inside++
		}
	}
	return inside / (STEPS * STEPS)
}

/** Paints a colour over whatever is already there, at the given coverage. */
function over({ pixels, size, column, row, colour, amount }) {
	if (amount <= 0) return
	const offset = (row * size + column) * 4
	const alpha = (colour.alpha ?? 255) / 255 * amount
	const was = pixels[offset + 3] / 255
	const now = alpha + was * (1 - alpha)
	if (now <= 0) return
	const mix = (channel, had) => Math.round((colour[channel] * alpha + had * was * (1 - alpha)) / now)
	pixels[offset] = mix('red', pixels[offset])
	pixels[offset + 1] = mix('green', pixels[offset + 1])
	pixels[offset + 2] = mix('blue', pixels[offset + 2])
	pixels[offset + 3] = Math.round(now * 255)
}

function appPixels({ size }) {
	const pixels = Buffer.alloc(size * size * 4)
	const scale = size / GRID
	const plate = { x: 0, y: 0, width: size, height: size, radius: size * 0.22 }
	const bars = BARS.map((bar, at) => ({
		x: bar.x * scale,
		y: ((GRID - bar.height) / 2) * scale,
		width: bar.width * scale,
		height: bar.height * scale,
		radius: (bar.width * scale) / 2,
		colour: at === 1 ? ACCENT : TEXT,
	}))
	for (let row = 0; row < size; row++) {
		for (let column = 0; column < size; column++) {
			over({ pixels, size, column, row, colour: SURFACE, amount: coverage({ column, row, ...plate }) })
			for (const bar of bars) {
				over({ pixels, size, column, row, colour: bar.colour, amount: coverage({ column, row, ...bar }) })
			}
		}
	}
	return pixels
}

// Writing a PNG ───────────────────────────────────────────────────────────────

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

function png({ size, pixels }) {
	const header = Buffer.alloc(13)
	header.writeUInt32BE(size, 0)
	header.writeUInt32BE(size, 4)
	header[8] = 8 // bit depth
	header[9] = 6 // RGBA
	const scanlines = Buffer.concat(
		Array.from({ length: size }, (_, row) =>
			Buffer.concat([Buffer.from([0]), pixels.subarray(row * size * 4, (row + 1) * size * 4)]),
		),
	)
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk({ type: 'IHDR', body: header }),
		chunk({ type: 'IDAT', body: deflateSync(scanlines, { level: 9 }) }),
		chunk({ type: 'IEND', body: Buffer.alloc(0) }),
	])
}

function write({ out, size, pixels }) {
	const file = png({ size, pixels })
	writeFileSync(out, file)
	console.log(`wrote ${out} (${file.length} bytes, ${size}x${size})`)
}

const APP_SIZE = 256
write({ out: process.argv[2] ?? 'assets/windows/tray.png', size: GRID, pixels: trayPixels() })
write({ out: process.argv[3] ?? 'assets/windows/icon.png', size: APP_SIZE, pixels: appPixels({ size: APP_SIZE }) })
