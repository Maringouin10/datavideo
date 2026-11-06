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
  /** Live video frames: callback(cameraId, jpegBytes). Returns an unsubscribe function. */
  onFrame: (callback) => {
    const listener = (_event, id, jpeg) => callback(id, jpeg);
    ipcRenderer.on('ptz:frame', listener);
    return () => ipcRenderer.removeListener('ptz:frame', listener);
  },
  /** Person boxes for the picture overlay: callback({camera, boxes:[{id,x,y,w,h,target,visible}], status}). */
  onBoxes: (callback) => {
    const listener = (_event, message) => {
      if (message.type === 'boxes') callback(message.data);
    };
    ipcRenderer.on('ptz:event', listener);
    return () => ipcRenderer.removeListener('ptz:event', listener);
  },
  /** Subscribe to {type:'state'|'log'|'update', data}. Returns an unsubscribe function. */
  on: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('ptz:event', listener);
    return () => ipcRenderer.removeListener('ptz:event', listener);
  },
});
