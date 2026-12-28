const { app, BrowserWindow, Menu, Notification, Tray, ipcMain, net, protocol, safeStorage, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_ORIGIN = 'app://afterdark';
const WEB_ROOT = path.join(__dirname, 'www');
const startHidden = process.argv.includes('--hidden');

let window = null;
let tray = null;
let quitting = false;

// Lets a lost connection recover quickly while the window is hidden.
app.commandLine.appendSwitch('disable-background-timer-throttling');

// A fixed origin gives the interface normal web behaviour without running a local server.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
]);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (!process.windowsStore) app.setAppUserModelId('com.mk.afterdark');
  app.on('second-instance', showWindow);
  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(start);
}

function apiOrigin() {
  const config = fs.readFileSync(path.join(WEB_ROOT, 'config.js'), 'utf8');
  return new URL(config.match(/^window\.AFTERDARK_API\s*=\s*['"]([^'"]+)['"]/m)[1]).origin;
}

function start() {
  const api = apiOrigin();
  const policy = [
    "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
    `connect-src ${api} ${api.replace(/^http/, 'ws')}`, "base-uri 'none'", "form-action 'none'"
  ].join('; ');

  protocol.handle('app', async request => {
    const url = new URL(request.url);
    const file = path.normalize(path.join(WEB_ROOT, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)));
    if (url.host !== 'afterdark' || !file.startsWith(WEB_ROOT + path.sep)) return new Response('Not found', { status: 404 });
    try {
      const response = await net.fetch(pathToFileURL(file).toString());
      const headers = new Headers(response.headers);
      headers.set('Content-Security-Policy', policy);
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });

  // The interface only needs to copy the invitation ID.
  session.defaultSession.setPermissionRequestHandler((_contents, permission, allow) => allow(permission === 'clipboard-sanitized-write'));

  Menu.setApplicationMenu(null);
  createWindow();
  createTray();
}

function createWindow() {
  window = new BrowserWindow({
    width: 440, height: 820, minWidth: 360, minHeight: 560,
    title: 'Afterdark', backgroundColor: '#111016', show: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false
    }
  });
  window.once('ready-to-show', () => { if (!startHidden) window.show(); });
  window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
    explainTrayOnce();
  });
  // Without this, a hidden window would mark messages as read before anyone has seen them.
  const reportHidden = () => window.webContents.send('hidden', !window.isVisible() || window.isMinimized());
  for (const event of ['show', 'hide', 'minimize', 'restore']) window.on(event, reportHidden);
  window.webContents.on('did-finish-load', reportHidden);
  window.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.loadURL(`${APP_ORIGIN}/index.html`);
}

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createTray() {
  const icon = process.platform === 'win32' ? 'tray.ico' : 'icon.png';
  tray = new Tray(path.join(__dirname, 'assets', icon));
  tray.setToolTip('Afterdark');
  const menu = [{ label: 'Open Afterdark', click: showWindow }];
  // Windows manages startup itself for Microsoft Store apps.
  if (!process.windowsStore) {
    menu.push({
      label: 'Start with Windows', type: 'checkbox',
      checked: app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin,
      click: item => app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] })
    });
  }
  menu.push({ type: 'separator' }, { label: 'Quit', click: () => app.quit() });
  tray.setContextMenu(Menu.buildFromTemplate(menu));
  tray.on('click', showWindow);
}

function explainTrayOnce() {
  const marker = path.join(app.getPath('userData'), 'tray-explained');
  if (fs.existsSync(marker)) return;
  fs.writeFileSync(marker, '');
  new Notification({
    title: 'Afterdark is still running',
    body: 'You’ll keep getting notifications. To quit, right-click the Afterdark icon next to the clock.'
  }).show();
}

function openExternal(url) {
  if (/^https:\/\//.test(url)) shell.openExternal(url);
}

// Messages from the interface. Anything not sent by our own page is ignored.
const sessionFile = () => path.join(app.getPath('userData'), 'session.bin');
let memoryToken = null;
function handle(channel, callback) {
  ipcMain.handle(channel, (event, value) => {
    if (!event.senderFrame || !event.senderFrame.url.startsWith(`${APP_ORIGIN}/`)) throw new Error('Not allowed.');
    return callback(value);
  });
}
handle('token:load', () => {
  if (memoryToken) return memoryToken;
  try { return safeStorage.decryptString(fs.readFileSync(sessionFile())); } catch { return null; }
});
handle('token:save', token => {
  memoryToken = String(token);
  // Encrypted for this Windows user. Without encryption it is only kept until the app quits.
  if (safeStorage.isEncryptionAvailable()) fs.writeFileSync(sessionFile(), safeStorage.encryptString(memoryToken));
});
handle('token:clear', () => {
  memoryToken = null;
  fs.rmSync(sessionFile(), { force: true });
});
handle('external', url => openExternal(String(url)));

let shownNotification = null;
handle('notify', conversationId => {
  if (!Notification.isSupported() || (window.isVisible() && window.isFocused())) return;
  shownNotification?.close();
  shownNotification = new Notification({ title: 'Afterdark', body: 'You have a new message' });
  shownNotification.on('click', () => {
    showWindow();
    window.webContents.send('open-conversation', Number(conversationId));
  });
  shownNotification.show();
});
handle('notifications:clear', () => { shownNotification?.close(); shownNotification = null; });
