// Builds the Windows host into build/windows: the main process, its preload and the preview as CommonJS
// (Electron loads .cjs that way whatever package.json says), the bar's script as a module, and the page
// they need.
//
//   bun run build:windows
//
// Only Electron stays outside the bundle, because Electron brings its own. ws goes in: it was marked
// external while living in devDependencies, which a checkout never notices and a packaged build would
// have died on the first word spoken. Bundled, build/windows needs no node_modules beside it at all.

import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const OUT = join(ROOT, 'build', 'windows')

async function build({ entrypoints, options }: { entrypoints: string[]; options: Parameters<typeof Bun.build>[0] }) {
	const result = await Bun.build({
		entrypoints: entrypoints.map((file) => join(ROOT, file)),
		outdir: OUT,
		...options,
	})
	if (result.success) return
	console.error(result.logs.join('\n'))
	process.exit(1)
}

await rm(OUT, { recursive: true, force: true })
await mkdir(OUT, { recursive: true })

await build({
	entrypoints: [
		'src/windows/main/main.ts',
		'src/windows/main/preload.ts',
		'src/windows/main/preload-pill.ts',
		'src/windows/main/preload-settings.ts',
		'src/windows/main/preload-threads.ts',
		'src/windows/preview.ts',
		'src/windows/control-check.ts',
	],
	options: { target: 'node', format: 'cjs', naming: '[name].cjs', external: ['electron'] },
})
await build({
	entrypoints: [
		'src/windows/renderer/hud.ts',
		'src/windows/renderer/pill.ts',
		'src/windows/renderer/settings.ts',
		'src/windows/renderer/threads.ts',
	],
	options: { target: 'browser', format: 'esm' },
})
for (const file of ['hud.html', 'pill.html', 'settings.html', 'threads.html', 'pcm-worklet.js']) {
	await cp(join(ROOT, 'src/windows/renderer', file), join(OUT, file))
}
// The input helper ships as the script it is: PowerShell, not something to bundle.
for (const script of ['control-helper.ps1', 'dictation-hotkey.ps1', 'mouse-hotkey.ps1']) {
	await cp(join(ROOT, 'src/windows/main', script), join(OUT, script))
}
console.log(`built ${OUT}`)
