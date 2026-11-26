// The dictation pill only listens: it has no way to send anything back.

import { contextBridge, ipcRenderer } from 'electron'
import { PILL_CHANNEL, type PillEvent } from './ipc'

contextBridge.exposeInMainWorld('bolPill', {
	onEvent: (handler: (event: PillEvent) => void) => {
		ipcRenderer.on(PILL_CHANNEL, (_event, payload: PillEvent) => handler(payload))
	},
})
