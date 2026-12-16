'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gr', {
  navigate: (href) => ipcRenderer.send('gr:navigate', href),
  appendNext: () => ipcRenderer.invoke('gr:append-next'),
  reextract: () => ipcRenderer.send('gr:extract'),
  hide: () => ipcRenderer.send('gr:hide-reader'),
  moveWindow: (dx, dy) => ipcRenderer.send('gr:move', { dx, dy }),
  resizeHeight: (h) => ipcRenderer.send('gr:resize-height', h),
  resizeBy: (dw, dh, anchorX, anchorY) => ipcRenderer.send('gr:resize-by', { dw, dh, anchorX, anchorY }),
  reanchor: () => ipcRenderer.send('gr:reanchor'),
  contextMenu: (x, y) => ipcRenderer.send('gr:context-menu', { x, y }),
  useText: (text, title) => ipcRenderer.send('gr:use-text', { text, title }),
  setStyle: (patch) => ipcRenderer.send('gr:set-style', patch),
  setIgnoreMouse: (value) => ipcRenderer.send('gr:ignore-mouse', value),
  setScroll: (top) => ipcRenderer.send('gr:set-scroll', top),
  getInit: () => ipcRenderer.invoke('gr:get-init'),
  toc: () => ipcRenderer.invoke('gr:toc'),
  onArticle: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('gr:article', h);
    return () => ipcRenderer.removeListener('gr:article', h);
  },
  onStyle: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('gr:style', h);
    return () => ipcRenderer.removeListener('gr:style', h);
  },
  onFixOpen: (cb) => {
    const h = () => cb();
    ipcRenderer.on('gr:fix-open', h);
    return () => ipcRenderer.removeListener('gr:fix-open', h);
  },
  onTocOpen: (cb) => {
    const h = () => cb();
    ipcRenderer.on('gr:toc-open', h);
    return () => ipcRenderer.removeListener('gr:toc-open', h);
  },
  onStatus: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('gr:status', h);
    return () => ipcRenderer.removeListener('gr:status', h);
  }
});
