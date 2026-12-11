import {contextBridge, ipcRenderer, webUtils} from 'electron';

/** The only bridge between the page and the backend. No Node.js APIs reach the page. */
contextBridge.exposeInMainWorld('assetvault', {
  invoke: (command: string, args?: Record<string, unknown>) => ipcRenderer.invoke('av:invoke', command, args),
  onTransfer: (callback: (event: unknown) => void) => {
    const listener = (_: unknown, event: unknown) => callback(event);
    ipcRenderer.on('av:transfer', listener);
    return () => {
      ipcRenderer.removeListener('av:transfer', listener);
    };
  },
  /** Files of mapped projects were downloaded, freed or pinned. */
  onCloudLocal: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('av:cloud-local', listener);
    return () => {
      ipcRenderer.removeListener('av:cloud-local', listener);
    };
  },
  /** An app update was found, is downloading, or is ready to install. */
  onUpdate: (callback: (status: unknown) => void) => {
    const listener = (_: unknown, status: unknown) => callback(status);
    ipcRenderer.on('av:update', listener);
    return () => {
      ipcRenderer.removeListener('av:update', listener);
    };
  },
  /** Starts dragging cached files (by their avfile:// URLs) out of the window. */
  startDrag: (urls: string[]) => ipcRenderer.send('av:drag', urls),
  /** Local path of a file or folder dropped onto the window. */
  pathForFile: (file: File) => webUtils.getPathForFile(file),
});
