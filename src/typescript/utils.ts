/** Compile-time proof that every case of a union is handled. */
export function exhaustiveGuard(arg: never): never {
	throw new Error(`Unhandled case: ${JSON.stringify(arg)}`)
}

/**
 * Opens a web page in the user's default browser. On Windows this goes through url.dll rather than
 * `start`, which is a cmd builtin and would re-parse the address.
 */
export async function openUrl({ url }: { url: string }): Promise<void> {
	const cmd = process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['open', url]
	await sh({ cmd })
}

/** Run a command and return its trimmed stdout. */
export async function sh({ cmd }: { cmd: string[] }): Promise<string> {
	const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'ignore' })
	const out = await new Response(p.stdout).text()
	await p.exited
	return out.trim()
}
