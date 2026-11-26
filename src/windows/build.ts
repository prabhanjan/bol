// Builds the Windows host into build/windows: the main process, its preload and the preview as CommonJS
// (Electron loads .cjs that way whatever package.json says), the bar's script as a module, and the page
// they need.
//
//   bun run build:windows
//
// Electron and ws stay outside the bundle: Electron brings its own, and ws is a plain dependency.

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
		'src/windows/preview.ts',
		'src/windows/control-check.ts',
	],
	options: { target: 'node', format: 'cjs', naming: '[name].cjs', external: ['electron', 'ws'] },
})
await build({ entrypoints: ['src/windows/renderer/hud.ts'], options: { target: 'browser', format: 'esm' } })
for (const file of ['hud.html', 'pcm-worklet.js']) {
	await cp(join(ROOT, 'src/windows/renderer', file), join(OUT, file))
}
// The input helper ships as the script it is: PowerShell, not something to bundle.
await cp(join(ROOT, 'src/windows/main/control-helper.ps1'), join(OUT, 'control-helper.ps1'))
console.log(`built ${OUT}`)
