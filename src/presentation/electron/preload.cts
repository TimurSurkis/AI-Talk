import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('aiTalk', {
  connect: (sessionId: string) => ipcRenderer.send('engine:connect', sessionId),
  closeReady: () => ipcRenderer.send('window:close-ready'),
  forceClose: () => ipcRenderer.send('window:force-close'),
});

ipcRenderer.on('engine:port', (event, sessionId: string) => {
  window.postMessage({ type: 'engine-port', sessionId }, '*', event.ports);
});
ipcRenderer.on('engine:exit', (_event, sessionId: string) => {
  window.postMessage({ type: 'engine-exit', sessionId }, '*');
});
ipcRenderer.on('window:closing', () => window.postMessage({ type: 'window-closing' }, '*'));
