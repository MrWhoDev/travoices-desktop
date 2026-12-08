'use strict';
/**
 * The small, safe bridge the TRAVoices site can use inside the desktop app
 * (window.travoicesDesktop). Nothing else from the computer is reachable from the page,
 * and only the TRAVoices site gets it (the main process checks the sender too).
 */
const { contextBridge, ipcRenderer } = require('electron');

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const ORIGIN = arg('tv-origin');
const VERSION = arg('tv-version');

if (ORIGIN && location.origin === ORIGIN) {
  contextBridge.exposeInMainWorld('travoicesDesktop', {
    platform: process.platform,
    version: VERSION,
    /** Unread count on the Dock / taskbar (0 clears it). */
    setBadge: (n) => ipcRenderer.send('tv:badge', Number(n) || 0),
    /** Bring the app window to the front. */
    focus: () => ipcRenderer.send('tv:focus'),
    /** Bounce the Dock icon / flash the taskbar button. */
    attention: () => ipcRenderer.send('tv:attention'),
    /** In a call: keep the computer awake. */
    setInCall: (on) => ipcRenderer.send('tv:call', !!on),
  });
}
