'use strict';

/**
 * The only bridge between the (sandboxed, Node-less) UI and the main process.
 * The page gets `window.ptz` with exactly two capabilities: call a named action, and listen
 * to pushed events. Everything else stays in the main process.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ptz', {
  /** @returns {Promise<any>} the action result; rejects with the error message */
  invoke: async (action, params) => {
    const r = await ipcRenderer.invoke('ptz:invoke', String(action), params ?? {});
    if (!r || !r.ok) throw new Error(r ? r.error : 'no response');
    return r.result;
  },
  /** Subscribe to {type:'state'|'log'|'update', data}. Returns an unsubscribe function. */
  on: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('ptz:event', listener);
    return () => ipcRenderer.removeListener('ptz:event', listener);
  },
});
