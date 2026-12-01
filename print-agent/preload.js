'use strict';
// v2.19 包 D：sandbox 渲染进程的唯一桥。
// 只暴露白名单事件订阅，不暴露 ipcRenderer / require / process 等能力。
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel) {
  return (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

contextBridge.exposeInMainWorld('printAgent', {
  onLog: subscribe('agent:log'),
  onStatus: subscribe('agent:status'),
  onPrinters: subscribe('agent:printers'),
  onConfig: subscribe('agent:config'),
});
