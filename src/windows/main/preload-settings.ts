// The settings window's bridge: two channels, nothing else exposed.

import { contextBridge, ipcRenderer } from 'electron'
import { SETTINGS_CHANNEL, SETTINGS_INPUT_CHANNEL, type SettingsEvent, type SettingsInput } from './ipc'

contextBridge.exposeInMainWorld('bolSettings', {
	onEvent: (handler: (event: SettingsEvent) => void) => {
		ipcRenderer.on(SETTINGS_CHANNEL, (_event, payload: SettingsEvent) => handler(payload))
	},
	send: (input: SettingsInput) => ipcRenderer.send(SETTINGS_INPUT_CHANNEL, input),
})
