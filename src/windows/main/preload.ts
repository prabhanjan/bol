// The only bridge between the host and the bar's page: two channels, nothing else exposed.

import { contextBridge, ipcRenderer } from 'electron'
import { HOST_CHANNEL, WINDOW_CHANNEL, type HostEvent, type WindowEvent } from './ipc'

contextBridge.exposeInMainWorld('bol', {
	onEvent: (handler: (event: HostEvent) => void) => {
		ipcRenderer.on(HOST_CHANNEL, (_event, payload: HostEvent) => handler(payload))
	},
	send: (event: WindowEvent) => ipcRenderer.send(WINDOW_CHANNEL, event),
})
