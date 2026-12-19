// Which failures get another socket, and what a person is told about the ones that do not.
//
// The case behind this: an antivirus product inspecting HTTPS terminates the connection itself and
// presents its own certificate, to some connections and not others. A measured run against the speech
// endpoint had roughly half the handshakes intercepted, interleaved minute by minute, so one failed
// socket says nothing about whether the next one will work.

import { describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { WebSocket } from 'ws'
import { discard, isWorthRetrying, keyterms, wording } from './stt-claude'

const failure = ({ code, message = 'something went wrong' }: { code?: string; message?: string }) =>
	Object.assign(new Error(message), code == null ? {} : { code })

describe('deciding to try again', () => {
	test('a chain that could not be verified is worth another socket', () => {
		for (const code of [
			'SELF_SIGNED_CERT_IN_CHAIN',
			'DEPTH_ZERO_SELF_SIGNED_CERT',
			'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
			'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
			'CERT_UNTRUSTED',
		]) {
			expect(isWorthRetrying({ error: failure({ code }) })).toBe(true)
		}
	})

	test('a connection dropped underneath is worth another socket', () => {
		expect(isWorthRetrying({ error: failure({ code: 'ECONNRESET' }) })).toBe(true)
		expect(isWorthRetrying({ error: failure({ code: 'ETIMEDOUT' }) })).toBe(true)
	})

	test('the words alone are enough when ws swallowed the code', () => {
		// What actually reached the log: a message, no code on the error ws passed up.
		expect(isWorthRetrying({ error: failure({ message: 'self signed certificate in certificate chain' }) })).toBe(
			true,
		)
	})

	test('a refused login is not, however many times it is tried', () => {
		expect(isWorthRetrying({ error: failure({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' }) })).toBe(false)
		expect(isWorthRetrying({ error: failure({ message: 'Unexpected server response: 401' }) })).toBe(false)
	})
})

describe('what it says when trying again did not help', () => {
	test('an inspected connection is explained in words, and says what to do about it', () => {
		const said = wording({ error: failure({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }) })
		expect(said).toContain('inspecting the connection')
		expect(said).toContain('api.anthropic.com')
		// Not "self signed certificate in certificate chain", which is true and no use to anybody.
		expect(said).not.toContain('certificate chain')
	})

	test('anything else is reported as it came', () => {
		expect(wording({ error: failure({ message: 'Unexpected server response: 503' }) })).toBe(
			'Listening failed: Unexpected server response: 503',
		)
	})
})

describe('the words the recognizer is told to expect', () => {
	test('the caller’s own come first, then the built-in ones', () => {
		const list = keyterms({ extra: ['Prabhanjan', 'Reyansh'] }).split(',')
		expect(list.slice(0, 2)).toEqual(['Prabhanjan', 'Reyansh'])
		expect(list).toContain('Claude Code')
	})

	test('the same word twice is sent once, whatever its capitals', () => {
		const list = keyterms({ extra: ['claude', 'Claude', 'CLAUDE'] }).split(',')
		expect(list.filter((term) => term.toLowerCase() === 'claude')).toEqual(['claude'])
	})

	test('a comma inside a term would split it, so it becomes a space', () => {
		expect(keyterms({ extra: ['Panigrahi, Prabhanjan'] }).split(',')[0]).toBe('Panigrahi Prabhanjan')
	})

	test('blank entries are left out rather than sent as nothing', () => {
		expect(keyterms({ extra: ['  ', ''] }).split(',')).not.toContain('')
	})

	test('over the limit, whole terms are dropped and none is cut short', () => {
		// Half a name is worse than no name: a word the recognizer now expects and nobody will say.
		const long = Array.from({ length: 60 }, (_unused, at) => `Name${at}`.padEnd(30, 'x'))
		const sent = keyterms({ extra: long })
		expect(sent.length).toBeLessThanOrEqual(1024)
		for (const term of sent.split(',')) expect(long.includes(term) || term.length < 30).toBe(true)
		expect(sent.split(',').every((term) => term.trim() !== '')).toBe(true)
	})

	test('with nothing extra it is still the built-in list', () => {
		expect(keyterms({ extra: [] }).split(',')).toContain('Anthropic')
	})
})

describe('closing a socket that has not connected yet', () => {
	// A server that accepts the connection and never answers the upgrade: the socket stays connecting,
	// which is where it is when a capture is cancelled before the recognizer is reached. Bun stands in its
	// own WebSocket for ws, so the throw itself only happens under Electron's Node -- checked there by
	// hand: close() on a connecting ws with no listeners throws, discard() does not.
	const silentServer = () =>
		new Promise<{ server: Server; port: number }>((resolve) => {
			const server = createServer(() => {})
			server.listen(0, '127.0.0.1', () => {
				const address = server.address()
				resolve({ server, port: typeof address === 'object' && address != null ? address.port : 0 })
			})
		})

	test('discard closes it without a word', async () => {
		const { server, port } = await silentServer()
		const socket = new WebSocket(`ws://127.0.0.1:${port}`)
		socket.on('open', () => {})
		expect(() => discard({ socket })).not.toThrow()
		await new Promise((resolve) => setTimeout(resolve, 50))
		server.close()
	})
})
