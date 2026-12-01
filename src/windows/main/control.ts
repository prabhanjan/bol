// Operating Windows: what the brain's control tools (src/typescript/control.ts) actually do here.
// The Mac app's equivalent is src/swift/control/computer-control.swift.
//
// Two pieces: this file, which decides what to do and where on screen, and control-helper.ps1, which is
// the only thing that touches the pointer, the keyboard and the framebuffer. Screenshots come from the
// helper as well, so a pixel in a picture and a pixel the pointer can reach are the same pixel —
// physical pixels of the virtual desktop, whatever each monitor's scaling is.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { clipboard } from 'electron'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HERE } from './here'
import { MODIFIER_KEYS, parseCombo } from './keys'
import { log } from './log'

/**
 * Screenshots are scaled down so the longer edge is at most this many pixels: enough to read a whole
 * screen, cheap enough to look at often. `zoom` is there for detail. The Mac app uses the same number.
 */
const MAX_IMAGE_EDGE = 1568
const JPEG_QUALITY = 70
const HELPER_TIMEOUT_MS = 60_000
/** Nothing waits longer than this, whatever the model asks for. */
const MAX_DURATION_SECONDS = 30

export type ControlAction = {
	name: string
	coordinate?: [number, number]
	startCoordinate?: [number, number]
	region?: [number, number, number, number]
	text?: string
	repeat?: number
	scrollDirection?: string
	scrollAmount?: number
	duration?: number
	app?: string
	display?: string
	actions?: ControlAction[]
}

export type ControlResult = { text: string; isError: boolean; images: string[] }

type Display = { name: string; left: number; top: number; width: number; height: number; primary: boolean }

/** The window holding the keyboard: its handle, and enough about it to name in the log. */
export type Front = { window: number; title: string; process: string }

/** How the pixels of the latest screenshot line up with the screen. */
type Mapping = { display: Display; scale: number }

const ok = ({ text, images = [] }: { text: string; images?: string[] }): ControlResult => ({
	text,
	isError: false,
	images,
})
const failed = ({ text }: { text: string }): ControlResult => ({ text, isError: true, images: [] })

export class Control {
	private helper: ChildProcessWithoutNullStreams | null = null
	private pending = new Map<string, (reply: Record<string, unknown>) => void>()
	private seq = 0
	private displays: Display[] = []
	/** A monitor the model picked with switch_display, or null to follow the frontmost window. */
	private chosenDisplay: string | null = null
	private mapping: Mapping | null = null
	private shots = 0

	// The helper ────────────────────────────────────────────────────────────────

	private start() {
		if (this.helper != null) return
		const script = join(HERE, 'control-helper.ps1')
		const child = spawn(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
			{ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
		) as ChildProcessWithoutNullStreams
		this.helper = child
		createInterface({ input: child.stdout }).on('line', (line) => {
			let reply: Record<string, unknown>
			try {
				reply = JSON.parse(line)
			} catch {
				log({ msg: `control: unparseable reply ${line.slice(0, 200)}` })
				return
			}
			const resolve = this.pending.get(String(reply['id']))
			this.pending.delete(String(reply['id']))
			resolve?.(reply)
		})
		createInterface({ input: child.stderr }).on('line', (line) => log({ msg: `control helper: ${line}` }))
		child.on('exit', (code) => {
			log({ msg: `control: helper stopped (code ${code})` })
			this.helper = null
			for (const resolve of this.pending.values()) resolve({ error: 'the helper stopped' })
			this.pending.clear()
		})
		child.on('error', (error) => log({ msg: `control: helper could not start (${error.message})` }))
	}

	stop() {
		const child = this.helper
		this.helper = null
		child?.stdin.end()
		child?.kill()
	}

	/** One request to the helper. Rejects nothing: a failure comes back as `error` for the model to read. */
	private ask({ request }: { request: Record<string, unknown> }): Promise<Record<string, unknown>> {
		this.start()
		const child = this.helper
		if (child == null || child.stdin.destroyed) {
			return Promise.resolve({ error: 'Windows input is unavailable (PowerShell did not start).' })
		}
		const id = `h${++this.seq}`
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id)
				resolve({ error: 'Windows did not respond in time.' })
			}, HELPER_TIMEOUT_MS)
			this.pending.set(id, (reply) => {
				clearTimeout(timer)
				resolve(reply)
			})
			child.stdin.write(JSON.stringify({ ...request, id }) + '\n')
		})
	}

	// Focus ─────────────────────────────────────────────────────────────────────

	/**
	 * Which window has the keyboard right now, as a handle to give back to `activate` later. Read before
	 * Bol shows a window of its own, because by the time Bol is in front the answer is Bol.
	 *
	 * The title and process come too, only so that a paste that went nowhere can be read back out of the
	 * log afterwards. A handle on its own says nothing to anybody.
	 */
	async frontWindow(): Promise<Front | null> {
		const front = await this.ask({ request: { name: 'foreground' } })
		const handle = Number(front['window'] ?? 0)
		if (!Number.isFinite(handle) || handle === 0) return null
		return {
			window: handle,
			title: String(front['title'] ?? ''),
			process: String(front['process'] ?? ''),
		}
	}

	/**
	 * Give the keyboard back to a window `frontWindow` returned. Windows only permits this from whichever
	 * process is in front, so it must be asked for while Bol's own window is still showing: hide first and
	 * the request is refused. False means Windows said no, which is not an error — it is a paste that has
	 * nowhere to go, and the caller is expected to have somewhere else to put the text.
	 */
	async activate({ window }: { window: number }): Promise<boolean> {
		const reply = await this.ask({ request: { name: 'activate', window } })
		return reply['ok'] === true
	}

	// Screens ───────────────────────────────────────────────────────────────────

	private async readDisplays(): Promise<Display[]> {
		const reply = await this.ask({ request: { name: 'displays' } })
		const displays = reply['displays']
		if (Array.isArray(displays) && displays.length > 0) this.displays = displays as Display[]
		return this.displays
	}

	/** The monitor to work on: the one the model chose, else the one holding the frontmost window. */
	private async activeDisplay(): Promise<Display | null> {
		const displays = await this.readDisplays()
		if (displays.length === 0) return null
		if (this.chosenDisplay != null) {
			const chosen = displays.find((display) => display.name === this.chosenDisplay)
			if (chosen != null) return chosen
		}
		const front = await this.ask({ request: { name: 'foreground' } })
		const x = Number(front['left'] ?? 0) + Number(front['width'] ?? 0) / 2
		const y = Number(front['top'] ?? 0) + Number(front['height'] ?? 0) / 2
		const holding = displays.find(
			(display) =>
				x >= display.left &&
				x < display.left + display.width &&
				y >= display.top &&
				y < display.top + display.height,
		)
		return holding ?? displays.find((display) => display.primary) ?? displays[0] ?? null
	}

	/** Takes a picture of a rectangle of the desktop and returns the file, or null when it failed. */
	private async capture({
		left,
		top,
		width,
		height,
	}: {
		left: number
		top: number
		width: number
		height: number
	}): Promise<{ path: string; width: number; height: number } | null> {
		const path = join(tmpdir(), `bol-shot-${Date.now()}-${++this.shots}.jpg`)
		const reply = await this.ask({
			request: {
				name: 'capture',
				left: Math.round(left),
				top: Math.round(top),
				width: Math.round(width),
				height: Math.round(height),
				maxEdge: MAX_IMAGE_EDGE,
				quality: JPEG_QUALITY,
				// .NET takes forward slashes, and they survive JSON without escaping.
				path: path.replaceAll('\\', '/'),
			},
		})
		if (reply['error'] != null) return null
		return { path, width: Number(reply['width']), height: Number(reply['height']) }
	}

	/**
	 * Where a point in the latest screenshot is on screen. Without a screenshot to go by, the frontmost
	 * window's monitor is assumed, so a click still lands somewhere sensible.
	 */
	private async toScreen({ point }: { point: [number, number] }): Promise<{ x: number; y: number } | null> {
		if (this.mapping == null) {
			const display = await this.activeDisplay()
			if (display == null) return null
			this.mapping = { display, scale: Math.min(1, MAX_IMAGE_EDGE / Math.max(display.width, display.height)) }
		}
		const { display, scale } = this.mapping
		return {
			x: Math.round(
				Math.min(Math.max(display.left + point[0] / scale, display.left), display.left + display.width - 1),
			),
			y: Math.round(
				Math.min(Math.max(display.top + point[1] / scale, display.top), display.top + display.height - 1),
			),
		}
	}

	private modifiersOf({ text }: { text: string | undefined }): number[] {
		if (text == null || text.trim() === '') return []
		const combo = parseCombo({ text })
		return (combo?.modifiers ?? []).map((modifier) => MODIFIER_KEYS[modifier])
	}

	// Actions ───────────────────────────────────────────────────────────────────

	private async screenshot(): Promise<ControlResult> {
		const display = await this.activeDisplay()
		if (display == null) return failed({ text: 'Bol could not see any monitors.' })
		const shot = await this.capture(display)
		if (shot == null) return failed({ text: 'The screenshot failed.' })
		this.mapping = { display, scale: shot.width / display.width }
		const others = this.displays.filter((other) => other.name !== display.name).map((other) => other.name)
		const where = others.length === 0 ? '' : ` Other monitors: ${others.join(', ')} (switch_display).`
		return ok({
			text: `Screenshot of ${display.name}, ${display.width} by ${display.height} pixels, shown at ${shot.width} by ${shot.height}.${where}`,
			images: [shot.path],
		})
	}

	private async zoom({ region }: { region: [number, number, number, number] }): Promise<ControlResult> {
		const topLeft = await this.toScreen({ point: [region[0], region[1]] })
		const bottomRight = await this.toScreen({ point: [region[2], region[3]] })
		if (topLeft == null || bottomRight == null) return failed({ text: 'Bol could not see any monitors.' })
		const width = Math.max(8, bottomRight.x - topLeft.x)
		const height = Math.max(8, bottomRight.y - topLeft.y)
		const shot = await this.capture({ left: topLeft.x, top: topLeft.y, width, height })
		if (shot == null) return failed({ text: 'The zoom failed.' })
		// Deliberately leaves the mapping alone: later clicks still refer to the full screenshot.
		return ok({
			text: `Zoomed into ${width} by ${height} pixels. Coordinates still refer to the last full screenshot.`,
			images: [shot.path],
		})
	}

	private async click({ action }: { action: ControlAction }): Promise<ControlResult> {
		const buttons: Record<string, { button: string; count: number }> = {
			left_click: { button: 'left', count: 1 },
			right_click: { button: 'right', count: 1 },
			middle_click: { button: 'middle', count: 1 },
			double_click: { button: 'left', count: 2 },
			triple_click: { button: 'left', count: 3 },
		}
		const kind = buttons[action.name]
		if (kind == null || action.coordinate == null) return failed({ text: 'That click needs a coordinate.' })
		const at = await this.toScreen({ point: action.coordinate })
		if (at == null) return failed({ text: 'Bol could not see any monitors.' })
		const reply = await this.ask({
			request: {
				name: 'button',
				button: kind.button,
				press: 'click',
				count: kind.count,
				x: at.x,
				y: at.y,
				modifiers: this.modifiersOf({ text: action.text }),
			},
		})
		if (reply['error'] != null) return failed({ text: String(reply['error']) })
		const held = action.text == null || action.text === '' ? '' : ` holding ${action.text}`
		return ok({
			text: `${kind.count === 1 ? 'Clicked' : `Clicked ${kind.count} times`} at ${action.coordinate[0]}, ${action.coordinate[1]}${held}.`,
		})
	}

	private async drag({ action }: { action: ControlAction }): Promise<ControlResult> {
		if (action.coordinate == null) return failed({ text: 'A drag needs somewhere to let go.' })
		const to = await this.toScreen({ point: action.coordinate })
		const from =
			action.startCoordinate == null
				? await this.cursorOnScreen()
				: await this.toScreen({ point: action.startCoordinate })
		if (to == null || from == null) return failed({ text: 'Bol could not work out where to drag.' })
		const reply = await this.ask({
			request: { name: 'drag', fromX: from.x, fromY: from.y, toX: to.x, toY: to.y },
		})
		if (reply['error'] != null) return failed({ text: String(reply['error']) })
		return ok({ text: `Dragged to ${action.coordinate[0]}, ${action.coordinate[1]}.` })
	}

	private async cursorOnScreen(): Promise<{ x: number; y: number } | null> {
		const reply = await this.ask({ request: { name: 'cursor' } })
		if (reply['error'] != null) return null
		return { x: Number(reply['x']), y: Number(reply['y']) }
	}

	private async scroll({ action }: { action: ControlAction }): Promise<ControlResult> {
		if (action.coordinate == null) return failed({ text: 'Scrolling needs a coordinate.' })
		const at = await this.toScreen({ point: action.coordinate })
		if (at == null) return failed({ text: 'Bol could not see any monitors.' })
		const amount = action.scrollAmount ?? 3
		const direction = action.scrollDirection ?? 'down'
		const vertical = direction === 'up' ? amount : direction === 'down' ? -amount : 0
		const horizontal = direction === 'right' ? amount : direction === 'left' ? -amount : 0
		const reply = await this.ask({
			request: {
				name: 'scroll',
				x: at.x,
				y: at.y,
				vertical,
				horizontal,
				modifiers: this.modifiersOf({ text: action.text }),
			},
		})
		if (reply['error'] != null) return failed({ text: String(reply['error']) })
		return ok({ text: `Scrolled ${direction} by ${amount}.` })
	}

	private async key({ action }: { action: ControlAction }): Promise<ControlResult> {
		if (action.text == null) return failed({ text: 'That needs a key to press.' })
		const combo = parseCombo({ text: action.text })
		if (combo?.key == null) return failed({ text: `Bol does not know the key "${action.text}".` })
		const keys = [...combo.modifiers.map((modifier) => MODIFIER_KEYS[modifier]), combo.key]
		if (action.name === 'hold_key') {
			const seconds = Math.min(action.duration ?? 1, MAX_DURATION_SECONDS)
			const reply = await this.ask({ request: { name: 'hold', keys, seconds } })
			if (reply['error'] != null) return failed({ text: String(reply['error']) })
			return ok({ text: `Held ${action.text} for ${seconds} seconds.` })
		}
		const repeat = Math.min(Math.max(action.repeat ?? 1, 1), 100)
		const reply = await this.ask({ request: { name: 'press', keys, repeat } })
		if (reply['error'] != null) return failed({ text: String(reply['error']) })
		return ok({ text: repeat === 1 ? `Pressed ${action.text}.` : `Pressed ${action.text} ${repeat} times.` })
	}

	/**
	 * The brain's look_at_screen tool, which on the Mac runs screencapture and AppleScript itself. Here it
	 * comes through the same channel as everything else: the frontmost window, and a picture of it.
	 */
	private async lookAtScreen({ action }: { action: ControlAction }): Promise<ControlResult> {
		const front = await this.ask({ request: { name: 'foreground' } })
		const display = await this.activeDisplay()
		const width = Number(front['width'] ?? 0)
		const height = Number(front['height'] ?? 0)
		const isWindow = (action.text ?? 'window') === 'window' && width > 32 && height > 32
		const area = isWindow ? { left: Number(front['left']), top: Number(front['top']), width, height } : display
		if (area == null) return failed({ text: 'Bol could not see any monitors.' })
		const shot = await this.capture(area)
		const lines = [`Frontmost app: ${front['process'] === '' ? 'unknown' : front['process']}`]
		if (front['title'] !== '') lines.push(`Window: ${front['title']}`)
		if (shot == null) {
			return failed({ text: `${lines.join('\n')}\n(The screenshot failed.)` })
		}
		return ok({ text: lines.join('\n'), images: [shot.path] })
	}

	private async perform({ action }: { action: ControlAction }): Promise<ControlResult> {
		switch (action.name) {
			case 'screenshot':
				return this.screenshot()
			case 'look_at_screen':
				return this.lookAtScreen({ action })
			case 'zoom':
				return action.region == null
					? failed({ text: 'Zoom needs a region.' })
					: this.zoom({ region: action.region })
			case 'left_click':
			case 'right_click':
			case 'middle_click':
			case 'double_click':
			case 'triple_click':
				return this.click({ action })
			case 'left_click_drag':
				return this.drag({ action })
			case 'left_mouse_down':
			case 'left_mouse_up': {
				const at = (await this.cursorOnScreen()) ?? { x: 0, y: 0 }
				const reply = await this.ask({
					request: {
						name: 'button',
						button: 'left',
						press: action.name === 'left_mouse_down' ? 'down' : 'up',
						x: at.x,
						y: at.y,
						modifiers: [],
					},
				})
				return reply['error'] != null
					? failed({ text: String(reply['error']) })
					: ok({ text: action.name === 'left_mouse_down' ? 'Holding the left button.' : 'Let go.' })
			}
			case 'mouse_move': {
				if (action.coordinate == null) return failed({ text: 'A move needs a coordinate.' })
				const at = await this.toScreen({ point: action.coordinate })
				if (at == null) return failed({ text: 'Bol could not see any monitors.' })
				const reply = await this.ask({ request: { name: 'move', x: at.x, y: at.y } })
				return reply['error'] != null
					? failed({ text: String(reply['error']) })
					: ok({ text: `Moved to ${action.coordinate[0]}, ${action.coordinate[1]}.` })
			}
			case 'scroll':
				return this.scroll({ action })
			case 'type': {
				if (action.text == null || action.text === '') return failed({ text: 'There was nothing to type.' })
				const reply = await this.ask({ request: { name: 'text', text: action.text } })
				return reply['error'] != null
					? failed({ text: String(reply['error']) })
					: ok({ text: `Typed ${action.text.length} characters.` })
			}
			case 'key':
			case 'hold_key':
				return this.key({ action })
			case 'cursor_position': {
				const at = await this.cursorOnScreen()
				if (at == null) return failed({ text: 'Bol could not find the pointer.' })
				if (this.mapping == null) await this.toScreen({ point: [0, 0] })
				const { display, scale } = this.mapping!
				return ok({
					text: `The pointer is at ${Math.round((at.x - display.left) * scale)}, ${Math.round((at.y - display.top) * scale)}.`,
				})
			}
			case 'open_application': {
				if (action.app == null || action.app === '') return failed({ text: 'Which app?' })
				const reply = await this.ask({ request: { name: 'launch', app: action.app } })
				return reply['error'] != null
					? failed({ text: `Windows could not open ${action.app}: ${reply['error']}` })
					: ok({ text: `Opened ${action.app}.` })
			}
			case 'switch_display': {
				const wanted = action.display ?? 'auto'
				if (wanted.toLowerCase() === 'auto') {
					this.chosenDisplay = null
					this.mapping = null
					return ok({ text: 'Following the frontmost window again.' })
				}
				const displays = await this.readDisplays()
				const chosen = displays.find((display) => display.name.toLowerCase() === wanted.toLowerCase())
				if (chosen == null) {
					return failed({
						text: `No monitor called ${wanted}. There is ${displays.map((d) => d.name).join(', ')}.`,
					})
				}
				this.chosenDisplay = chosen.name
				this.mapping = null
				return ok({ text: `Screenshots now show ${chosen.name}.` })
			}
			case 'read_clipboard': {
				// Electron types this as string in one process and a promise in another; await covers both.
				const text = await clipboard.readText()
				return ok({ text: text === '' ? 'The clipboard is empty.' : text })
			}
			case 'write_clipboard': {
				if (action.text == null) return failed({ text: 'There was nothing to copy.' })
				await clipboard.writeText(action.text)
				return ok({ text: 'Copied.' })
			}
			case 'wait': {
				const seconds = Math.min(Math.max(action.duration ?? 1, 0), MAX_DURATION_SECONDS)
				await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
				return ok({ text: `Waited ${seconds} seconds.` })
			}
			case 'computer_batch': {
				const steps = action.actions ?? []
				if (steps.length === 0) return failed({ text: 'The batch was empty.' })
				const lines: string[] = []
				const images: string[] = []
				for (const [index, step] of steps.entries()) {
					const result = await this.perform({ action: step })
					lines.push(`${index + 1}. ${result.text}`)
					images.push(...result.images)
					if (result.isError) {
						return { text: lines.join('\n'), isError: true, images }
					}
				}
				return ok({ text: lines.join('\n'), images })
			}
			default:
				return failed({ text: `Bol cannot do "${action.name}" on Windows.` })
		}
	}

	/** What the host calls: one action from the brain, one result to send back. */
	async run({ action }: { action: ControlAction }): Promise<ControlResult> {
		try {
			return await this.perform({ action })
		} catch (e) {
			log({ msg: `control: ${action.name} failed (${e})` })
			return failed({ text: `That did not work: ${(e as Error).message}` })
		}
	}
}
