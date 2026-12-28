// 영상통화 PC 앱 (Windows, Electron)
//
// 서버의 웹 클라이언트(https://chat.begentgroup.com)를 창에 띄우고, PC 앱만의 기능을 더한다.
//   - 트레이 상주: 창을 닫아도 백그라운드에서 서버 연결을 유지해 전화와 메시지를 받는다
//   - Windows 시작 시 자동 실행 (창 없이 트레이로 시작)
//   - 전화가 오면 창을 앞으로 띄우고 작업 표시줄을 깜빡인다. 안 읽은 메시지 수를 배지로 표시
//   - videocall:// 링크(회의 참여, 친구 추가)로 앱을 연다
//   - 화면 공유 대상(화면/창) 고르기
//   - Begent Store 에 새 버전이 올라오면 알림 (12시간마다 확인, 트레이 메뉴에서 직접 확인)
//
// 다른 서버로 접속:  npm start -- --server=http://localhost:8080   (또는 환경변수 VIDEOCALL_SERVER)
// 로그인(Begent 계정, SSO) 화면은 창 안에서 연다. 다른 SSO 서버:  --sso=http://localhost:3000  (또는 VIDEOCALL_SSO)
'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, session, desktopCapturer, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const DEFAULT_SERVER = 'https://chat.begentgroup.com';
const SERVER = (process.argv.find((a) => a.startsWith('--server='))?.slice(9) || process.env.VIDEOCALL_SERVER || DEFAULT_SERVER).replace(/\/+$/, '');
const ORIGIN = new URL(SERVER).origin;
const SSO_ORIGIN = new URL(process.argv.find((a) => a.startsWith('--sso='))?.slice(6) || process.env.VIDEOCALL_SSO || 'https://sso.begentgroup.com').origin;
const PROTOCOL = 'videocall';
const APP_ID = 'com.example.videocall.desktop';
const START_HIDDEN = process.argv.includes('--hidden');
const ICON = path.join(__dirname, 'assets', 'icon.png');
/** 웹 페이지가 요청할 수 있는 권한 (우리 서버 페이지만) */
const ALLOWED_PERMISSIONS = new Set(['media', 'notifications', 'display-capture', 'clipboard-sanitized-write', 'fullscreen', 'speaker-selection']);

let win = null;
let tray = null;
let quitting = false;
let rendererReady = false;
let unread = 0;
let ringing = false;
const pendingLinks = [];

// ---------------------------------------------------------------------------
// 설정 (userData/settings.json)
// ---------------------------------------------------------------------------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const DEFAULT_SETTINGS = { autoStart: true, closeToTray: true, trayNoticeShown: false, skippedVersion: '' };
/** 웹 페이지가 바꿀 수 있는 설정 (켜기/끄기) */
const USER_SETTINGS = new Set(['autoStart', 'closeToTray']);
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) };
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch (e) {
    console.error('설정 저장 실패', e);
  }
}

/** Windows 시작 시 자동 실행 (설치된 앱에서만. 개발 중에는 electron.exe 가 등록되므로 하지 않는다) */
function applyAutoStart() {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: settings.autoStart, args: ['--hidden'] });
}

// ---------------------------------------------------------------------------
// 시작
// ---------------------------------------------------------------------------
app.setAppUserModelId(APP_ID); // Windows 알림에 앱 이름이 나오도록

if (!app.requestSingleInstanceLock()) {
  // 이미 실행 중이면 그쪽으로 링크를 넘기고 끝낸다 (second-instance 이벤트)
  app.quit();
} else {
  registerProtocol();
  queueLinkFromArgs(process.argv);

  app.on('second-instance', (_e, argv) => {
    queueLinkFromArgs(argv);
    showWindow();
  });

  app.whenReady().then(() => {
    loadSettings();
    applyAutoStart();
    setupSession();
    createWindow();
    createTray();
    Menu.setApplicationMenu(null);
    startUpdateCheck();
  });

  app.on('before-quit', () => {
    quitting = true;
  });
  // 창이 숨겨져도 앱은 계속 실행 (트레이)
  app.on('window-all-closed', () => {
    if (quitting || !settings.closeToTray) app.quit();
  });
}

function registerProtocol() {
  if (process.defaultApp) {
    // 개발 중 (electron . 으로 실행)
    if (process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}

function queueLinkFromArgs(argv) {
  const link = argv.find((a) => a.toLowerCase().startsWith(`${PROTOCOL}://`));
  if (link) openLink(link);
}

/** 링크를 웹 페이지로 넘긴다 (페이지가 아직 준비되지 않았으면 준비된 뒤에) */
function openLink(url) {
  if (rendererReady && win) {
    win.webContents.send('open-link', url);
    showWindow();
  } else {
    pendingLinks.push(url);
  }
}

// ---------------------------------------------------------------------------
// 창
// ---------------------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 720,
    minHeight: 500,
    show: false,
    title: '영상통화',
    icon: ICON,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // 창이 숨겨져 있어도 서버 연결과 타이머가 느려지지 않게
      backgroundThrottling: false,
      // 벨소리를 사용자 클릭 없이 재생
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    if (!START_HIDDEN) win.show();
  });

  win.on('close', (e) => {
    if (quitting || !settings.closeToTray) return;
    e.preventDefault();
    win.hide();
    if (!settings.trayNoticeShown && tray) {
      settings.trayNoticeShown = true;
      saveSettings();
      tray.displayBalloon({
        title: '영상통화가 백그라운드에서 실행 중입니다',
        content: '전화와 메시지를 계속 받습니다. 완전히 끄려면 트레이 아이콘을 오른쪽 클릭해 종료하세요.',
        iconType: 'info',
      });
    }
  });

  const wc = win.webContents;
  // 우리 서버와 로그인(SSO) 화면 밖으로는 이동하지 않고, 외부 링크는 기본 브라우저로 연다
  wc.on('will-navigate', (e, url) => {
    if (isOurs(url) || isSso(url) || url.startsWith('file:')) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isOurs(url) && /\/m\/[a-z-]+/i.test(new URL(url).pathname)) openLink(url); // 대화 속 회의 링크는 앱에서
    else if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 서버에 연결할 수 없으면 안내 페이지
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* 취소 */ || url.startsWith('file:')) return;
    rendererReady = false;
    win.loadFile(path.join(__dirname, 'offline.html'), { query: { server: SERVER, error: desc } });
  });
  wc.on('render-process-gone', () => {
    rendererReady = false;
    setTimeout(() => win && !win.isDestroyed() && win.loadURL(SERVER), 1000);
  });
  // F5 새로고침, Ctrl+Shift+I 개발자 도구
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5') { rendererReady = false; wc.reload(); e.preventDefault(); }
    if (input.control && input.shift && input.key.toLowerCase() === 'i') { wc.toggleDevTools(); e.preventDefault(); }
  });

  win.loadURL(SERVER);
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function isSso(url) {
  try {
    return new URL(url).origin === SSO_ORIGIN;
  } catch {
    return false;
  }
}

function isOurs(url) {
  try {
    return new URL(url).origin === ORIGIN;
  } catch {
    return false;
  }
}

/** IPC 를 보낸 쪽이 우리 페이지(서버 페이지 또는 안내 페이지)인지 */
function trusted(e) {
  const url = e.senderFrame?.url || '';
  return isOurs(url) || url.startsWith('file:');
}

// ---------------------------------------------------------------------------
// 권한, 화면 공유
// ---------------------------------------------------------------------------
function setupSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(isOurs(details.requestingUrl || wc.getURL()) && ALLOWED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => isOurs(origin) && ALLOWED_PERMISSIONS.has(permission));

  // getDisplayMedia(): 화면/창 목록을 웹 페이지에 보여 주고 고른 것을 공유한다
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (!isOurs(request.securityOrigin || request.frame?.url || '')) return callback({});
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 200 } });
      const list = sources
        .filter((s) => !win || s.id !== win.getMediaSourceId())
        .map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }));
      const id = await askRenderer(list);
      const chosen = sources.find((s) => s.id === id);
      callback(chosen ? { video: chosen } : {});
    } catch (e) {
      console.error('화면 공유 실패', e);
      callback({});
    }
  });
}

const sourceRequests = new Map();
let sourceRequestId = 0;
function askRenderer(list) {
  return new Promise((resolve) => {
    const id = ++sourceRequestId;
    const timer = setTimeout(() => { sourceRequests.delete(id); resolve(null); }, 120_000);
    sourceRequests.set(id, (value) => { clearTimeout(timer); resolve(value); });
    win.webContents.send('pick-source', id, list);
  });
}

// ---------------------------------------------------------------------------
// 트레이, 배지
// ---------------------------------------------------------------------------
function createTray() {
  const img = nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' });
  tray = new Tray(img);
  tray.setToolTip('영상통화');
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  tray.on('balloon-click', () => {
    if (!balloonUpdate) return;
    const latest = balloonUpdate;
    balloonUpdate = null;
    showWindow();
    promptUpdate(latest);
  });
  tray.on('balloon-closed', () => { balloonUpdate = null; });
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '영상통화 열기', click: showWindow },
      { type: 'separator' },
      {
        label: 'Windows 시작 시 자동 실행',
        type: 'checkbox',
        checked: settings.autoStart,
        enabled: app.isPackaged,
        click: (item) => setSetting('autoStart', item.checked),
      },
      {
        label: '창을 닫으면 트레이로',
        type: 'checkbox',
        checked: settings.closeToTray,
        click: (item) => setSetting('closeToTray', item.checked),
      },
      { type: 'separator' },
      { label: `업데이트 확인 (현재 ${app.getVersion()})`, click: () => checkStoreUpdate({ manual: true }) },
      { label: '종료', click: () => { quitting = true; app.quit(); } },
    ])
  );
}

function setSetting(key, value) {
  if (!USER_SETTINGS.has(key)) return;
  settings[key] = !!value;
  saveSettings();
  if (key === 'autoStart') applyAutoStart();
  updateTrayMenu();
}

/** 작업 표시줄 아이콘 위에 붙일 빨간 점 */
let badgeImage = null;
function badge() {
  if (badgeImage) return badgeImage;
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
      const a = Math.max(0, Math.min(1, size / 2 - d));
      const i = (y * size + x) * 4; // BGRA
      buf[i] = 0x38;
      buf[i + 1] = 0x38;
      buf[i + 2] = 0xd9;
      buf[i + 3] = Math.round(a * 255);
    }
  }
  badgeImage = nativeImage.createFromBitmap(buf, { width: size, height: size });
  return badgeImage;
}

function setUnread(n) {
  unread = Math.max(0, Math.floor(n) || 0);
  tray?.setToolTip(unread ? `영상통화 · 안 읽은 메시지 ${unread}개` : '영상통화');
  if (win && !win.isDestroyed()) {
    win.setOverlayIcon(unread ? badge() : null, unread ? `안 읽은 메시지 ${unread}개` : '');
    if (unread && !win.isFocused()) win.flashFrame(true);
    if (!unread) win.flashFrame(false);
  }
}

/** 전화가 오면 창을 맨 앞에 띄우고, 끝나면 원래대로 */
function setRinging(on) {
  if (!win || win.isDestroyed() || ringing === on) return;
  ringing = on;
  if (on) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.setAlwaysOnTop(true, 'screen-saver');
    win.moveTop();
    win.focus();
    win.flashFrame(true);
  } else {
    win.setAlwaysOnTop(false);
    win.flashFrame(false);
  }
}

// ---------------------------------------------------------------------------
// 업데이트 알림 (Begent Store, 규격: https://store.begentgroup.com/docs/update-api)
// 스토어에 올릴 때의 버전(store.mjs deploy --version)은 package.json 의 version 과 같게 쓴다.
// ---------------------------------------------------------------------------
const STORE = 'https://store.begentgroup.com';
const STORE_SLUG = 'app-86d374';
const UPDATE_INTERVAL = 12 * 3600_000;
let updateBusy = false;
let balloonUpdate = null;

function startUpdateCheck() {
  if (!app.isPackaged) return; // 개발 중에는 확인하지 않는다 (트레이 메뉴로는 가능)
  setTimeout(() => checkStoreUpdate(), 10_000);
  setInterval(() => checkStoreUpdate(), UPDATE_INTERVAL);
}

/** 새 버전이 있으면 알린다. 자동 확인의 실패는 조용히 무시하고, manual 이면 결과를 대화상자로 알린다 */
async function checkStoreUpdate({ manual = false } = {}) {
  if (updateBusy) return;
  updateBusy = true;
  try {
    const url = `${STORE}/api/v1/apps/${STORE_SLUG}/version?platform=windows&current=${encodeURIComponent(app.getVersion())}`;
    let j = null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) j = await res.json();
    } catch {
      /* 무시 */
    }
    if (!j) {
      if (manual) await showMessage({ type: 'warning', message: '업데이트를 확인할 수 없습니다.', detail: '인터넷 연결을 확인하고 다시 시도하세요.' });
      return;
    }
    if (!j.update_available || !j.latest) {
      if (manual) await showMessage({ type: 'info', message: '최신 버전입니다.', detail: `현재 버전 ${app.getVersion()}` });
      return;
    }
    const latest = { version: j.latest.version, notes: j.latest.notes || '', pageUrl: j.latest.page_url || j.page_url };
    if (!manual && settings.skippedVersion === latest.version) return; // "나중에"를 누른 버전
    if (!manual && (!win || win.isDestroyed() || !win.isVisible())) {
      // 트레이에만 있을 때는 창을 띄우지 않고 풍선 알림으로 (누르면 업데이트 안내)
      balloonUpdate = latest;
      tray?.displayBalloon({ title: `영상통화 새 버전 ${latest.version}`, content: '눌러서 업데이트하세요.', iconType: 'info' });
      return;
    }
    await promptUpdate(latest);
  } finally {
    updateBusy = false;
  }
}

async function promptUpdate(latest) {
  const { response } = await showMessage({
    type: 'info',
    buttons: ['업데이트', '나중에'],
    defaultId: 0,
    cancelId: 1,
    message: `새 버전 ${latest.version} 이 있습니다.`,
    detail: `현재 버전 ${app.getVersion()}${latest.notes ? `\n\n${latest.notes}` : ''}`,
  });
  if (response === 0) {
    shell.openExternal(latest.pageUrl);
  } else {
    settings.skippedVersion = latest.version;
    saveSettings();
  }
}

function showMessage(opts) {
  const options = { title: '영상통화 업데이트', buttons: ['확인'], ...opts };
  return win && !win.isDestroyed() && win.isVisible() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

// ---------------------------------------------------------------------------
// 웹 페이지와 통신 (preload.js 의 window.desktop)
// ---------------------------------------------------------------------------
ipcMain.on('renderer-ready', (e) => {
  if (!trusted(e)) return;
  rendererReady = isOurs(e.senderFrame?.url || '');
  if (!rendererReady) return;
  for (const url of pendingLinks.splice(0)) win.webContents.send('open-link', url);
});
ipcMain.on('show-window', (e) => trusted(e) && showWindow());
ipcMain.on('set-unread', (e, n) => trusted(e) && setUnread(n));
ipcMain.on('set-ringing', (e, on) => trusted(e) && setRinging(!!on));
ipcMain.on('retry', (e) => {
  if (!trusted(e)) return;
  rendererReady = false;
  win.loadURL(SERVER);
});
ipcMain.on('pick-source-result', (e, id, value) => {
  if (!trusted(e)) return;
  const done = sourceRequests.get(id);
  if (!done) return;
  sourceRequests.delete(id);
  done(typeof value === 'string' ? value : null);
});
ipcMain.handle('get-settings', (e) => {
  if (!trusted(e)) return {};
  return { autoStart: settings.autoStart, closeToTray: settings.closeToTray, autoStartAvailable: app.isPackaged, version: app.getVersion(), server: SERVER };
});
ipcMain.handle('set-setting', (e, key, value) => {
  if (!trusted(e)) return false;
  setSetting(key, value);
  return true;
});
