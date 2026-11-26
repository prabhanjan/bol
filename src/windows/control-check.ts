// Does computer control actually work on this PC?
//
//   bun run control-check:windows
//
// Real clicks and real keystrokes, but aimed at a window this test puts up itself, so nothing else on the
// desktop is touched: it clicks into its own text box, types into it, and reads back what arrived. The
// clipboard is put back the way it was found.

import { app, BrowserWindow, clipboard, screen } from 'electron'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Control } from './main/control'

// Its own state, so running this while Bol is up does not fight over one profile.
app.setPath('userData', join(tmpdir(), 'bol-control-check'))

const PAGE = `data:text/html,${encodeURIComponent(`
<!doctype html><meta charset="utf-8">
<body style="margin:0;background:#101014;color:#fff;font:16px system-ui;display:flex;align-items:center;justify-content:center">
<input id="box" style="width:600px;height:70px;font-size:24px;padding:0 16px" autofocus>
</body>`)}`

const control = new Control()
const results: { name: string; isOk: boolean; detail: string }[] = []

function record({ name, isOk, detail }: { name: string; isOk: boolean; detail: string }) {
	results.push({ name, isOk, detail })
	console.log(`${isOk ? '✓' : '✘'} ${name}${detail === '' ? '' : `: ${detail}`}`)
}

const wait = ({ ms }: { ms: number }) => new Promise((resolve) => setTimeout(resolve, ms))

void app.whenReady().then(async () => {
	const display = screen.getPrimaryDisplay()
	const width = 800
	const height = 260
	const x = Math.round(display.bounds.x + (display.bounds.width - width) / 2)
	const y = Math.round(display.bounds.y + (display.bounds.height - height) / 2)
	const window = new BrowserWindow({
		width,
		height,
		x,
		y,
		show: false,
		alwaysOnTop: true,
		title: 'Bol control check',
	})
	await window.loadURL(PAGE)
	window.show()
	window.focus()
	await wait({ ms: 900 })

	// Where the text box is, in the pixels of a screenshot: the window's own geometry, scaled the way
	// Control scales a screenshot of this monitor.
	const scaleFactor = display.scaleFactor
	const physical = {
		left: Math.round(display.bounds.x * scaleFactor),
		top: Math.round(display.bounds.y * scaleFactor),
		width: Math.round(display.bounds.width * scaleFactor),
		height: Math.round(display.bounds.height * scaleFactor),
	}
	const shotScale = Math.min(1, 1568 / Math.max(physical.width, physical.height))
	const boxCentre: [number, number] = [
		Math.round(((x + width / 2) * scaleFactor - physical.left) * shotScale),
		Math.round(((y + height / 2) * scaleFactor - physical.top) * shotScale),
	]

	const shot = await control.run({ action: { name: 'screenshot' } })
	record({
		name: 'screenshot',
		isOk: !shot.isError && shot.images.length === 1,
		detail: shot.isError ? shot.text : (shot.text.split('.')[0] ?? ''),
	})

	const click = await control.run({ action: { name: 'left_click', coordinate: boxCentre } })
	record({ name: 'left_click', isOk: !click.isError, detail: click.text })
	await wait({ ms: 250 })

	const typed = await control.run({ action: { name: 'type', text: 'hello bol' } })
	record({ name: 'type', isOk: !typed.isError, detail: typed.text })
	await wait({ ms: 400 })
	const afterTyping = await window.webContents.executeJavaScript('document.querySelector("#box").value')
	record({
		name: 'the text arrived',
		isOk: afterTyping === 'hello bol',
		detail: `the box holds "${afterTyping}"`,
	})

	// Select all and replace it: this is the path a model takes to clear a field.
	const selectAll = await control.run({ action: { name: 'key', text: 'ctrl+a' } })
	record({ name: 'key ctrl+a', isOk: !selectAll.isError, detail: selectAll.text })
	await wait({ ms: 250 })
	await control.run({ action: { name: 'type', text: 'replaced' } })
	await wait({ ms: 400 })
	const afterReplace = await window.webContents.executeJavaScript('document.querySelector("#box").value')
	record({
		name: 'ctrl+a replaced it',
		isOk: afterReplace === 'replaced',
		detail: `the box holds "${afterReplace}"`,
	})

	const batch = await control.run({
		action: {
			name: 'computer_batch',
			actions: [
				{ name: 'key', text: 'ctrl+a' },
				{ name: 'key', text: 'backspace' },
				{ name: 'type', text: 'from a batch' },
			],
		},
	})
	await wait({ ms: 400 })
	const afterBatch = await window.webContents.executeJavaScript('document.querySelector("#box").value')
	record({
		name: 'computer_batch',
		isOk: !batch.isError && afterBatch === 'from a batch',
		detail: `the box holds "${afterBatch}"`,
	})

	// Put the clipboard back afterwards: it is the user's, not the test's.
	const kept = await clipboard.readText()
	await control.run({ action: { name: 'write_clipboard', text: 'bol-clipboard-check' } })
	const read = await control.run({ action: { name: 'read_clipboard' } })
	record({ name: 'the clipboard', isOk: read.text === 'bol-clipboard-check', detail: read.text })
	await clipboard.writeText(kept)

	// Dictation's delivery path: clipboard, then Ctrl+V into whatever has focus.
	await control.run({ action: { name: 'key', text: 'ctrl+a' } })
	await control.run({ action: { name: 'key', text: 'backspace' } })
	await control.run({ action: { name: 'write_clipboard', text: 'pasted by dictation' } })
	const paste = await control.run({ action: { name: 'key', text: 'ctrl+v' } })
	await wait({ ms: 400 })
	const afterPaste = await window.webContents.executeJavaScript('document.querySelector("#box").value')
	record({
		name: 'dictation paste (ctrl+v)',
		isOk: !paste.isError && afterPaste === 'pasted by dictation',
		detail: `the box holds "${afterPaste}"`,
	})

	const pointer = await control.run({ action: { name: 'cursor_position' } })
	record({ name: 'cursor_position', isOk: !pointer.isError, detail: pointer.text })

	const zoom = await control.run({
		action: {
			name: 'zoom',
			region: [boxCentre[0] - 200, boxCentre[1] - 60, boxCentre[0] + 200, boxCentre[1] + 60],
		},
	})
	record({ name: 'zoom', isOk: !zoom.isError && zoom.images.length === 1, detail: zoom.text })

	const looked = await control.run({ action: { name: 'look_at_screen', text: 'window' } })
	record({
		name: 'look_at_screen',
		isOk: !looked.isError && looked.images.length === 1,
		detail: looked.text.replace(/\n/g, ' · '),
	})

	control.stop()
	const failures = results.filter((result) => !result.isOk).length
	console.log(failures === 0 ? '\nComputer control works.' : `\n${failures} of ${results.length} checks failed.`)
	app.exit(failures === 0 ? 0 : 1)
})
