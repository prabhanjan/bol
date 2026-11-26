// The user's own MCP servers, in ~/.bol/mcp.json. The brain owns the file (src/typescript/mcp-config.ts)
// and reloads it the moment it changes, so Settings only has to list what is in it and write it back.
//
// The format is the one Claude Code, Claude Desktop and Cursor share, so a config can be pasted in as it
// is. Entries the host cannot make sense of are still listed, with the problem shown, rather than dropped.

import { readFile, writeFile } from 'node:fs/promises'
import { log } from './log'
import { MCP_FILE } from './paths'

/** One server, as Settings shows it. */
export type McpEntry = {
	name: string
	/** 'stdio' for a command, 'http' or 'sse' for a remote one. */
	kind: string
	/** The command line or the url, for the second line of the row. */
	summary: string
	/** `"disabled": true` keeps an entry in the file without loading it. */
	isEnabled: boolean
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/
/** Names the brain registers itself; a custom server cannot take one (src/typescript/constants.ts). */
const RESERVED = ['bol']

type File = { mcpServers?: Record<string, Record<string, unknown>> }

async function readFileJson(): Promise<{ parsed: File; raw: string } | { error: string }> {
	let raw: string
	try {
		raw = await readFile(MCP_FILE, 'utf8')
	} catch {
		return { parsed: {}, raw: '' } // no file yet: no servers
	}
	if (raw.trim() === '') return { parsed: {}, raw }
	try {
		const parsed = JSON.parse(raw)
		if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { error: 'mcp.json needs a top-level object' }
		}
		return { parsed: parsed as File, raw }
	} catch (e) {
		return { error: `mcp.json isn't valid JSON: ${(e as Error).message}` }
	}
}

function describe({ server }: { server: Record<string, unknown> }): { kind: string; summary: string } {
	if (typeof server['command'] === 'string') {
		const args = Array.isArray(server['args']) ? server['args'].map(String) : []
		return { kind: 'stdio', summary: [server['command'], ...args].join(' ') }
	}
	const url = typeof server['url'] === 'string' ? server['url'] : ''
	const type = server['type'] === 'sse' ? 'sse' : 'http'
	return { kind: type, summary: url }
}

/** What is in the file right now, in the order it is written. */
export async function entries(): Promise<{ entries: McpEntry[]; error?: string }> {
	const read = await readFileJson()
	if ('error' in read) return { entries: [], error: read.error }
	const servers = read.parsed.mcpServers
	if (servers == null || typeof servers !== 'object' || Array.isArray(servers)) return { entries: [] }
	const list: McpEntry[] = []
	for (const [name, server] of Object.entries(servers)) {
		if (server == null || typeof server !== 'object') continue
		list.push({ name, isEnabled: (server as Record<string, unknown>)['disabled'] !== true, ...describe({ server: server as Record<string, unknown> }) })
	}
	return { entries: list }
}

/** Runs a change over the file's servers and writes it back. Returns a message when it could not. */
async function change({ edit }: { edit: (servers: Record<string, Record<string, unknown>>) => string | null }): Promise<string | null> {
	const read = await readFileJson()
	if ('error' in read) return read.error
	const servers = read.parsed.mcpServers ?? {}
	const problem = edit(servers)
	if (problem != null) return problem
	try {
		await writeFile(MCP_FILE, JSON.stringify({ ...read.parsed, mcpServers: servers }, null, '\t') + '\n')
		return null
	} catch (e) {
		log({ msg: `mcp: could not save (${e})` })
		return `Couldn't save mcp.json: ${(e as Error).message}`
	}
}

export function setEnabled({ name, isEnabled }: { name: string; isEnabled: boolean }): Promise<string | null> {
	return change({
		edit: (servers) => {
			const server = servers[name]
			if (server == null) return `There is no server called ${name}.`
			if (isEnabled) delete server['disabled']
			else server['disabled'] = true
			return null
		},
	})
}

export function remove({ name }: { name: string }): Promise<string | null> {
	return change({
		edit: (servers) => {
			if (servers[name] == null) return `There is no server called ${name}.`
			delete servers[name]
			return null
		},
	})
}

/**
 * Adds the servers in a pasted config. Takes either a whole `{"mcpServers": {…}}` file or the inner
 * object, which is what a README usually shows.
 */
export function add({ json }: { json: string }): Promise<string | null> {
	let pasted: unknown
	try {
		pasted = JSON.parse(json)
	} catch (e) {
		return Promise.resolve(`That isn't valid JSON: ${(e as Error).message}`)
	}
	if (pasted == null || typeof pasted !== 'object' || Array.isArray(pasted)) {
		return Promise.resolve('Paste an object, like {"mcpServers": {…}}.')
	}
	const inner = (pasted as File).mcpServers ?? (pasted as Record<string, Record<string, unknown>>)
	const added = Object.entries(inner).filter(([, server]) => server != null && typeof server === 'object')
	if (added.length === 0) return Promise.resolve('No servers in that config.')
	for (const [name, server] of added) {
		if (!NAME.test(name)) return Promise.resolve(`“${name}” isn't a usable name: letters, digits, - and _ only.`)
		if (RESERVED.includes(name)) return Promise.resolve(`“${name}” is Bol's own server name. Pick another.`)
		if (typeof server['command'] !== 'string' && typeof server['url'] !== 'string') {
			return Promise.resolve(`“${name}” needs either a command or a url.`)
		}
	}
	return change({
		edit: (servers) => {
			for (const [name, server] of added) servers[name] = server
			return null
		},
	})
}
