// One log file, as on the Mac (~/.bol/bol.log there). Everything the host and the brain say lands here.

import { appendFileSync, mkdirSync } from 'node:fs'
import { BOL_DIR, LOG_FILE } from './paths'

let isDirReady = false

export function log({ msg }: { msg: string }) {
	const line = `${new Date().toISOString()} ${msg}\n`
	process.stdout.write(line)
	try {
		if (!isDirReady) {
			mkdirSync(BOL_DIR, { recursive: true })
			isDirReady = true
		}
		appendFileSync(LOG_FILE, line)
	} catch {}
}
