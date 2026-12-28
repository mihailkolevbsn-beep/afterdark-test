const { contextBridge, ipcRenderer } = require('electron');

let hidden = false;
let shownHandler = () => {};
ipcRenderer.on('hidden', (_event, value) => {
  hidden = value;
  if (!hidden) shownHandler();
});

contextBridge.exposeInMainWorld('AfterdarkNative', {
  platform: 'windows',
  loadToken: () => ipcRenderer.invoke('token:load'),
  saveToken: token => ipcRenderer.invoke('token:save', token),
  clearToken: () => ipcRenderer.invoke('token:clear'),
  notify: conversationId => ipcRenderer.invoke('notify', conversationId),
  clearNotifications: () => ipcRenderer.invoke('notifications:clear'),
  disableNotifications: () => {},
  isHidden: () => hidden,
  onShown: handler => { shownHandler = handler; },
  openExternal: url => ipcRenderer.invoke('external', url),
  onOpenConversation: handler => { ipcRenderer.on('open-conversation', (_event, id) => handler(id)); }
});
