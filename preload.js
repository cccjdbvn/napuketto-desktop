'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nap', {
  state: () => ipcRenderer.invoke('app:state'),
  settings: () => ipcRenderer.invoke('app:settings'),
  openPath: (target) => ipcRenderer.invoke('app:openPath', target),
  quit: () => ipcRenderer.invoke('app:quit'),

  start: (uin) => ipcRenderer.invoke('acc:start', uin),
  stop: (uin) => ipcRenderer.invoke('acc:stop', uin),
  restart: (uin) => ipcRenderer.invoke('acc:restart', uin),
  startAll: (uins) => ipcRenderer.invoke('accs:startAll', uins),
  stopAll: (uins) => ipcRenderer.invoke('accs:stopAll', uins),
  takeover: (uin) => ipcRenderer.invoke('acc:takeover', uin),
  takeoverAll: () => ipcRenderer.invoke('accs:takeoverAll'),

  logs: (opts) => ipcRenderer.invoke('logs:get', opts),
  bootstrapLogs: (opts) => ipcRenderer.invoke('logs:bootstrap', opts),
  fileLog: (opts) => ipcRenderer.invoke('logs:file', opts),

  qr: (uin) => ipcRenderer.invoke('qr:get', uin),

  configRaw: () => ipcRenderer.invoke('cfg:raw'),
  validateConfig: (raw) => ipcRenderer.invoke('cfg:validate', raw),
  saveConfig: (raw) => ipcRenderer.invoke('cfg:save', raw),
  saveConfigForm: (form) => ipcRenderer.invoke('cfg:saveForm', form),
  addAccount: (payload) => ipcRenderer.invoke('cfg:addAccount', payload),
  removeAccount: (payload) => ipcRenderer.invoke('cfg:removeAccount', payload),
  patchAccount: (payload) => ipcRenderer.invoke('cfg:patchAccount', payload),

  action: (payload) => ipcRenderer.invoke('action:call', payload),
  pickDataDir: () => ipcRenderer.invoke('app:pickDataDir'),

  launchInfo: () => ipcRenderer.invoke('launch:get'),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('launch:setLogin', enabled),
  setStartSupervisor: (enabled) => ipcRenderer.invoke('launch:setSupervisor', enabled),
  startSupervisor: () => ipcRenderer.invoke('launch:startSupervisor'),
  stopSupervisor: () => ipcRenderer.invoke('launch:stopSupervisor'),
  onAutoStart: (cb) => ipcRenderer.on('launch:autoStart', (_e, payload) => cb(payload)),

  closePref: () => ipcRenderer.invoke('win:getClosePref'),
  setMinimizeToTray: (enabled) => ipcRenderer.invoke('win:setClosePref', enabled),

  onState: (cb) => ipcRenderer.on('state:changed', (_e, payload) => cb(payload)),
  onLog: (cb) => ipcRenderer.on('log:line', (_e, payload) => cb(payload)),
  onQr: (cb) => ipcRenderer.on('qr:available', (_e, payload) => cb(payload)),
  onQrCleared: (cb) => ipcRenderer.on('qr:cleared', (_e, payload) => cb(payload)),
  onLoginState: (cb) => ipcRenderer.on('login:state', (_e, payload) => cb(payload)),
});
