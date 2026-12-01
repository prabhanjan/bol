// Which failures get another socket, and what a person is told about the ones that do not.
//
// The case behind this: an antivirus product inspecting HTTPS terminates the connection itself and
// presents its own certificate, to some connections and not others. A measured run against the speech
// endpoint had roughly half the handshakes intercepted, interleaved minute by minute, so one failed
// socket says nothing about whether the next one will work.

import { describe, expect, test } from 'bun:test'
import { isWorthRetrying, wording } from './stt-claude'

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
