import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('haoyueBall', {
  openMain: () => ipcRenderer.send('floating-ball:open-main')
})
