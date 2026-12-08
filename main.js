'use strict';
/**
 * TRAVoices desktop app (Mac + Windows).
 *
 * The app shows the live TRAVoices site in its own window, so every site update reaches
 * the app at once. On top of the site it adds what a browser tab can't do well:
 *  - keeps running in the background (tray on Windows, Dock on Mac): messages and calls keep arriving
 *  - calls keep going when the window is minimised (no background throttling) and the computer
 *    doesn't sleep in the middle of a call
 *  - a screen / window picker for screen sharing
 *  - unread badge on the Dock / taskbar
 *  - links to other sites open in the normal browser
 *
 * Security: the page gets no Node.js access (contextIsolation + sandbox). Only the TRAVoices
 * site can use the microphone, camera, screen sharing or the small bridge in preload.js.
 */
const {
  app, BrowserWindow, shell, session, Menu, Tray, nativeImage, desktopCapturer,
  ipcMain, systemPreferences, dialog, powerSaveBlocker, net,
} = require('electron');
const path = require('path');
const fs = require('fs');

const SITE = 'https://travoices-bu4.pages.dev';
const ORIGIN = new URL(SITE).origin;
const START_URL = `${SITE}/app`;
const DOWNLOAD_PAGE = `${SITE}/download`;
// Where new versions are published (GitHub Releases of the public releases repo)
const RELEASES_API = 'https://api.github.com/repos/MrWhoDev/travoices-desktop/releases/latest';

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';

let win = null;
let tray = null;
let quitting = false;
let callBlocker = null;

// Calls: sound may start without a click first (ring tone, people's voices)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (isWin) app.setAppUserModelId('xyz.travoices.desktop'); // needed for Windows notifications

// ------------------------------------------------------------------ helpers

const isOurs = (url) => {
  try { return new URL(url).origin === ORIGIN; } catch { return false; }
};
const isLocalFile = (url) => typeof url === 'string' && url.startsWith('file://');

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') shell.openExternal(u.href);
  } catch { /* not a link */ }
}

function showWindow() {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Remember the window size and position
const stateFile = () => path.join(app.getPath('userData'), 'window.json');
function loadBounds() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return null; }
}
function saveBounds() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  try { fs.writeFileSync(stateFile(), JSON.stringify({ ...win.getBounds(), max: win.isMaximized() })); } catch { /* read-only disk */ }
}

// ------------------------------------------------------------------ window

function createWindow() {
  const b = loadBounds();
  win = new BrowserWindow({
    width: b?.width ?? 1280,
    height: b?.height ?? 820,
    x: b?.x,
    y: b?.y,
    minWidth: 380,
    minHeight: 560,
    show: false,
    title: 'TRAVoices',
    backgroundColor: '#0A0B0D',
    autoHideMenuBar: true,
    icon: isMac ? undefined : path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false, // calls keep working while minimised
      additionalArguments: [`--tv-origin=${ORIGIN}`, `--tv-version=${app.getVersion()}`],
    },
  });
  if (b?.max) win.maximize();
  win.once('ready-to-show', () => win.show());

  const wc = win.webContents;
  wc.setUserAgent(`${wc.getUserAgent()} TRAVoicesDesktop/${app.getVersion()}`);

  // Only TRAVoices pages open inside the app; everything else goes to the normal browser
  wc.on('will-navigate', (e, url) => {
    if (isOurs(url) || isLocalFile(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isOurs(url)) wc.loadURL(url);
    else openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());

  // No internet → a small page with a "try again" button
  wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* cancelled */ || isLocalFile(url)) return;
    win.loadFile(path.join(__dirname, 'offline.html'), { query: { u: isOurs(url) ? url : START_URL } });
  });

  win.on('close', (e) => {
    saveBounds();
    // Closing the window keeps TRAVoices running (like Discord): messages and calls still arrive
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('resized', saveBounds);
  win.on('moved', saveBounds);
  win.on('closed', () => { win = null; });

  wc.loadURL(START_URL);
}

// ------------------------------------------------------------------ permissions

const ALLOWED = new Set(['media', 'notifications', 'fullscreen', 'clipboard-sanitized-write', 'display-capture']);

function setupPermissions() {
  const ses = session.defaultSession;

  ses.setPermissionCheckHandler((_wc, permission, origin) => isOurs(origin) && ALLOWED.has(permission));

  ses.setPermissionRequestHandler(async (wc, permission, callback, details) => {
    const from = details?.requestingUrl || wc?.getURL() || '';
    if (!isOurs(from) || !ALLOWED.has(permission)) return callback(false);
    // Mac: ask the system for the microphone / camera too (the window shows the prompt once)
    if (permission === 'media' && isMac) {
      const types = details?.mediaTypes ?? ['audio'];
      for (const t of types) {
        const kind = t === 'video' ? 'camera' : 'microphone';
        if (systemPreferences.getMediaAccessStatus(kind) !== 'granted') {
          const ok = await systemPreferences.askForMediaAccess(kind).catch(() => false);
          if (!ok) return callback(false);
        }
      }
    }
    callback(true);
  });

  // Screen sharing: the system picker on new Macs, otherwise our own picker
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    const from = request.securityOrigin || request.frame?.url || '';
    if (!isOurs(from)) return callback({});
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 200 },
      });
      const picked = await pickSource(sources);
      if (!picked) return callback({});
      // Sharing a screen's sound is supported on Windows
      callback(request.audioRequested && isWin && picked.id.startsWith('screen:')
        ? { video: picked, audio: 'loopback' }
        : { video: picked });
    } catch {
      callback({});
    }
  }, { useSystemPicker: true });
}

// The screen / window picker (picker.html)
let pickerState = null;
function pickSource(sources) {
  return new Promise((resolve) => {
    if (!sources.length) return resolve(null);
    if (pickerState) { pickerState.resolve(null); pickerState.win?.close(); }
    const picker = new BrowserWindow({
      parent: win || undefined,
      modal: !!win,
      width: 760,
      height: 560,
      resizable: false,
      minimizable: false,
      maximizable: false,
      title: 'Share your screen',
      backgroundColor: '#0A0B0D',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    let done = false;
    const finish = (src) => {
      if (done) return;
      done = true;
      pickerState = null;
      resolve(src);
      if (!picker.isDestroyed()) picker.close();
    };
    pickerState = {
      win: picker,
      resolve: finish,
      list: sources.map((s) => ({
        id: s.id,
        name: s.name,
        screen: s.id.startsWith('screen:'),
        thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
      })),
      byId: new Map(sources.map((s) => [s.id, s])),
    };
    picker.on('closed', () => finish(null));
    picker.loadFile(path.join(__dirname, 'picker.html'));
  });
}

const fromPicker = (e) => !!pickerState && e.sender === pickerState.win?.webContents;
ipcMain.handle('picker:list', (e) => (fromPicker(e) ? pickerState.list : []));
ipcMain.on('picker:choose', (e, id) => {
  if (!fromPicker(e)) return;
  const src = typeof id === 'string' ? pickerState.byId.get(id) : null;
  pickerState.resolve(src || null);
});

// ------------------------------------------------------------------ bridge for the site (preload.js)

const fromSite = (e) => isOurs(e.senderFrame?.url || '');

ipcMain.on('tv:badge', (e, n) => {
  if (!fromSite(e)) return;
  const count = Math.max(0, Math.min(999, Math.floor(Number(n) || 0)));
  if (isMac) app.dock?.setBadge(count ? String(count) : '');
  else app.setBadgeCount(count);
  if (isWin && win) win.setOverlayIcon(count ? badgeDot() : null, count ? `${count} unread` : '');
  if (tray) tray.setToolTip(count ? `TRAVoices (${count})` : 'TRAVoices');
});

ipcMain.on('tv:focus', (e) => { if (fromSite(e)) showWindow(); });

ipcMain.on('tv:attention', (e) => {
  if (!fromSite(e) || !win) return;
  if (isMac) app.dock?.bounce('informational');
  else if (!win.isFocused()) win.flashFrame(true);
});

// In a call: the computer doesn't go to sleep
ipcMain.on('tv:call', (e, on) => {
  if (!fromSite(e)) return;
  if (on && callBlocker === null) callBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!on && callBlocker !== null) { powerSaveBlocker.stop(callBlocker); callBlocker = null; }
});

let dot = null;
function badgeDot() {
  // Red dot shown on the Windows taskbar icon while there's something unread
  if (!dot) dot = nativeImage.createFromPath(path.join(__dirname, 'assets', 'badge.png'));
  return dot.isEmpty() ? null : dot;
}

// ------------------------------------------------------------------ menu and tray

function setupMenu() {
  const template = [
    ...(isMac ? [{
      label: 'TRAVoices',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'TRAVoices website', click: () => openExternal(SITE) },
        { label: 'Check for updates', click: () => checkForUpdate(true) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setupTray() {
  if (isMac) return; // the Dock does this on Mac
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  tray.setToolTip('TRAVoices');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open TRAVoices', click: showWindow },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

// ------------------------------------------------------------------ updates

const newer = (a, b) => {
  const pa = String(a).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
};

async function checkForUpdate(manual) {
  try {
    const r = await net.fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    if (j?.tag_name && newer(j.tag_name, app.getVersion())) {
      const { response } = await dialog.showMessageBox(win ?? undefined, {
        type: 'info',
        buttons: ['Download', 'Later'],
        defaultId: 0,
        cancelId: 1,
        message: 'A new version of TRAVoices is available',
        detail: `Version ${String(j.tag_name).replace(/^v/, '')} is ready. You have ${app.getVersion()}.`,
      });
      if (response === 0) openExternal(DOWNLOAD_PAGE);
    } else if (manual) {
      await dialog.showMessageBox(win ?? undefined, { type: 'info', message: 'TRAVoices is up to date', detail: `Version ${app.getVersion()}` });
    }
  } catch {
    if (manual) await dialog.showMessageBox(win ?? undefined, { type: 'warning', message: "Couldn't check for updates", detail: 'Check your internet connection and try again.' });
  }
}

// ------------------------------------------------------------------ start

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    setupPermissions();
    setupMenu();
    createWindow();
    setupTray();
    setTimeout(() => checkForUpdate(false), 15_000);
    setInterval(() => checkForUpdate(false), 6 * 60 * 60 * 1000);
  });

  app.on('activate', showWindow); // Mac: clicking the Dock icon
  app.on('before-quit', () => { quitting = true; saveBounds(); });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });

  // Nothing inside the app may open new windows or webviews on its own
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
  });
}
