// The threads window's bridge: two channels, nothing else exposed.

import { contextBridge, ipcRenderer } from 'electron'
import { THREADS_CHANNEL, THREADS_INPUT_CHANNEL, type ThreadsEvent, type ThreadsInput } from './ipc'

contextBridge.exposeInMainWorld('bolThreads', {
	onEvent: (handler: (event: ThreadsEvent) => void) => {
		ipcRenderer.on(THREADS_CHANNEL, (_event, payload: ThreadsEvent) => handler(payload))
	},
	send: (input: ThreadsInput) => ipcRenderer.send(THREADS_INPUT_CHANNEL, input),
})
