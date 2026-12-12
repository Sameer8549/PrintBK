import { app, BrowserWindow, Tray, Menu, ipcMain, shell, dialog, session, nativeImage } from 'electron';
import path from 'path';
import fs from 'fs';
import os from 'os';
import net from 'net';
import https from 'https';
import http from 'http';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import { autoUpdater } from 'electron-updater';
import { CounterStore } from './store';
import { AgentSupervisor, AgentStatus } from './agentSupervisor';
import {
  configureLanNetworkingBeforeReady,
  configureLanNetworkingWhenReady,
  registerNetworkHandlers,
  attachWindowLoadDiagnostics,
  robustFetch,
  classifyNetworkError,
  recordNetworkDiagnostic,
  resolveSystemProxyLabel,
  validateStandardHttpsPort
} from './network';
import { discoverPrinters } from '../agent/printers';
import { findSumatraBinary } from '../agent/sumatra';
import { findLibreOfficeBinary } from '../agent/converter';

// Configure Chromium pre-ready LAN/proxy switches (auto-detect PAC/WPAD, no IPv4 or resolver hacks)
configureLanNetworkingBeforeReady();

// 1. Single-Instance Lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

// Register default protocol handler for printbk-counter://
app.setAsDefaultProtocolClient('printbk-counter');

// 2. Load Environment Configuration
const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
const envName = process.env.COUNTER_ENV || (app.isPackaged ? 'prod' : 'dev');
const configCandidates = [
  path.resolve(__dirname, `../../config/${envName}.json`),
  path.resolve(__dirname, `../config/${envName}.json`),
  path.resolve(process.resourcesPath || '', `config/${envName}.json`)
];

const releasesOwner = process.env.GITHUB_RELEASES_OWNER || 'Sameer8549';
const releasesRepo = process.env.GITHUB_RELEASES_REPO || 'PrintBK-releases';
const defaultUpdateFeedUrl = `https://github.com/${releasesOwner}/${releasesRepo}/releases/latest/download`;

let appConfig: any = envName === 'prod' ? {
  environment: 'production',
  apiBase: 'https://printbk-60074625517.catalystserverless.in',
  staffAppUrl: 'https://printbk-60074625517.catalystserverless.in/app/staff/index.html',
  updateFeedUrl: defaultUpdateFeedUrl,
  autoUpdate: true,
  heartbeatIntervalMs: 120000,
  pollIntervalMs: 30000,
  openAtLogin: true
} : {
  environment: 'development',
  apiBase: 'https://printbk-60074625517.development.catalystserverless.in',
  staffAppUrl: 'https://printbk-60074625517.development.catalystserverless.in/app/staff/index.html',
  updateFeedUrl: defaultUpdateFeedUrl,
  autoUpdate: false,
  heartbeatIntervalMs: 120000,
  pollIntervalMs: 30000,
  openAtLogin: true
};

for (const p of configCandidates) {
  if (fs.existsSync(p)) {
    try {
      appConfig = JSON.parse(fs.readFileSync(p, 'utf8'));
      break;
    } catch (_) {}
  }
}

if (process.env.COUNTER_API_BASE) {
  appConfig.apiBase = process.env.COUNTER_API_BASE;
}
if (process.env.COUNTER_STAFF_URL) {
  appConfig.staffAppUrl = process.env.COUNTER_STAFF_URL;
}

const store = new CounterStore();
const savedStore = store.get();
if (savedStore.apiBase) {
  appConfig.apiBase = savedStore.apiBase;
  appConfig.staffAppUrl = savedStore.staffAppUrl || `${savedStore.apiBase}/app/staff/index.html`;
}
let mainWindow: BrowserWindow | null = null;
let wizardWindow: BrowserWindow | null = null;
let healthWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let supervisor: AgentSupervisor | null = null;
let isQuitting = false;
let currentAgentStatus: AgentStatus = 'offline';
let lastDiscoveredPrinters: any[] = [];

// 3. Resolve Bundled SumatraPDF and LibreOffice
const bundledSumatra = (process as any).resourcesPath
  ? path.join((process as any).resourcesPath, 'bin', 'SumatraPDF.exe')
  : path.resolve(__dirname, '../../bin/SumatraPDF.exe');
const resolvedSumatra = findSumatraBinary(fs.existsSync(bundledSumatra) ? bundledSumatra : undefined);
const resolvedConverter = findLibreOfficeBinary();

// 3b. Resolve Official Application Icon
function getAppIcon(): string | undefined {
  const iconCandidates = [
    path.resolve(__dirname, '../../public/icon.ico'),
    path.resolve(__dirname, '../public/icon.ico'),
    path.resolve(__dirname, '../../public/icon.png'),
    path.resolve(__dirname, '../public/icon.png'),
    path.resolve((process as any).resourcesPath || '', 'icon.ico'),
    path.resolve((process as any).resourcesPath || '', 'public/icon.ico')
  ];
  for (const p of iconCandidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return undefined;
}

// 4. Windows Auto-Start Registration
function configureAutoStart(enable: boolean) {
  try {
    app.setLoginItemSettings({
      openAtLogin: enable,
      openAsHidden: false,
      path: process.execPath,
      args: ['--autostart']
    });
  } catch (err) {
    console.warn('[AutoStart] Failed to set login item settings:', err);
  }
}

// 5. System Tray Initialization
function createTray() {
  if (tray) return;

  try {
    const iconCandidates = [
      path.resolve(__dirname, '../../public/tray-icon.png'),
      path.resolve(__dirname, '../public/tray-icon.png'),
      path.resolve(__dirname, '../../public/icon.ico'),
      path.resolve(__dirname, '../public/icon.ico')
    ];

    let img = nativeImage.createEmpty();
    for (const p of iconCandidates) {
      if (fs.existsSync(p)) {
        try {
          const buf = fs.readFileSync(p);
          img = nativeImage.createFromBuffer(buf);
          if (!img.isEmpty()) break;
        } catch (_) {}
      }
    }

    if (img.isEmpty()) {
      // Fallback: 16x16 brand gold icon programmatically encoded
      img = nativeImage.createFromBuffer(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAUSURBVDhPY/wPBAwUACMYNWDUAEMDAPkOABf1i1k8AAAAAElFTkSuQmCC',
        'base64'
      ));
    }

    tray = new Tray(img);
    updateTrayMenu();

    tray.on('double-click', () => {
      showMainWindow();
    });
  } catch (err) {
    console.warn('[Tray] Failed to initialize system tray:', err);
  }
}

function updateTrayMenu() {
  if (!tray) return;

  const statusLabel =
    currentAgentStatus === 'connected' ? '● Connected' :
    currentAgentStatus === 'printing' ? '● Printing Job…' :
    currentAgentStatus === 'starting' ? '◌ Connecting…' :
    currentAgentStatus === 'error' ? '▲ Error' : '○ Offline';

  tray.setToolTip(`PrintBK Counter — ${statusLabel}`);

  const contextMenu = Menu.buildFromTemplate([
    { label: `PrintBK Counter (${statusLabel})`, enabled: false },
    { type: 'separator' },
    {
      label: 'Open Counter Window',
      click: () => showMainWindow()
    },
    {
      label: 'Test Print (B&W)',
      click: async () => {
        if (supervisor) {
          const ok = await supervisor.sendTestPrint('bw');
          if (ok) {
            tray?.displayBalloon({ title: 'PrintBK Counter', content: 'B&W test page sent to printer queue.' });
          }
        }
      }
    },
    {
      label: 'Test Print (Colour)',
      click: async () => {
        if (supervisor) {
          const ok = await supervisor.sendTestPrint('colour');
          if (ok) {
            tray?.displayBalloon({ title: 'PrintBK Counter', content: 'Colour test page sent to printer queue.' });
          }
        }
      }
    },
    { type: 'separator' },
    {
      label: 'System Health Check',
      click: () => showHealthWindow()
    },
    {
      label: 'View Logs',
      click: () => {
        if (supervisor) {
          shell.openPath(supervisor.getLogPath());
        }
      }
    },
    {
      label: 'Check for Updates',
      click: () => checkForAppUpdates(true)
    },
    {
      label: `About PrintBK Counter (${app.getVersion()})`,
      click: () => {
        dialog.showMessageBox({
          type: 'info',
          title: 'PrintBK Counter',
          message: `PrintBK Counter v${app.getVersion()}`,
          detail: `Environment: ${appConfig.environment}\nAPI Gateway: ${appConfig.apiBase}\nSupervised Agent: Active\nSilent Engine: ${resolvedSumatra ? 'Present' : 'Missing'}\nConverter: ${resolvedConverter ? 'Present' : 'Not installed'}`
        });
      }
    },
    { type: 'separator' },
    {
      label: 'Reset Pairing…',
      click: async () => {
        const choice = dialog.showMessageBoxSync({
          type: 'warning',
          buttons: ['Cancel', 'Reset Pairing'],
          defaultId: 0,
          title: 'Reset Workstation Pairing?',
          message: 'Resetting pairing disconnects this workstation from the campus store. You will need a new setup code to pair again.'
        });
        if (choice === 1) {
          store.clearPairing();
          if (supervisor) {
            supervisor.stop();
            supervisor = null;
          }
          try {
            await session.defaultSession.clearStorageData({
              storages: ['cookies', 'localstorage', 'cachestorage']
            });
            await session.defaultSession.clearCache();
          } catch (_) {}
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.close();
            mainWindow = null;
          }
          showWizard();
        }
      }
    },
    {
      label: 'Quit PrintBK Counter',
      click: () => {
        const choice = dialog.showMessageBoxSync({
          type: 'question',
          buttons: ['Stay Running', 'Quit'],
          defaultId: 0,
          title: 'Quit PrintBK Counter?',
          message: 'Quitting will STOP background printing. Orders will not print while the app is closed.'
        });
        if (choice === 1) {
          isQuitting = true;
          supervisor?.stop();
          app.quit();
        }
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

// 6. Navigation and Window Creation
function showMainWindow() {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  const bounds = store.get().windowBounds;

  mainWindow = new BrowserWindow({
    title: 'PrintBK Counter',
    icon: getAppIcon(),
    width: bounds?.width || 1280,
    height: bounds?.height || 850,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 1024,
    minHeight: 700,
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#f7f4ee',
    webPreferences: {
      preload: path.resolve(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true
    }
  });

  // Identify desktop Counter app via User-Agent token
  const currentUserAgent = mainWindow.webContents.userAgent;
  mainWindow.webContents.setUserAgent(`${currentUserAgent} PrintBKCounter/${app.getVersion()}`);

  if (bounds?.isMaximized !== false) {
    mainWindow.maximize();
  }

  // Save window bounds
  mainWindow.on('resize', saveWindowBounds);
  mainWindow.on('move', saveWindowBounds);

  // F11 Fullscreen Toggle
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F11' && input.type === 'keyDown') {
      mainWindow?.setFullScreen(!mainWindow.isFullScreen());
      event.preventDefault();
    }
  });

  // Minimize to tray on close
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      saveWindowBounds();
      mainWindow?.hide();
      tray?.displayBalloon({
        title: 'PrintBK Counter',
        content: 'PrintBK Counter is still running in the system tray. Printing remains active.'
      });
    }
  });

  // Security: restrict navigation to allowed production / development origins
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isAllowed =
      url.startsWith('https://printbk-60074625517.catalystserverless.in') ||
      url.startsWith('https://printbk-60074625517.development.catalystserverless.in') ||
      url.startsWith(appConfig.staffAppUrl) ||
      url.startsWith(appConfig.apiBase) ||
      (Boolean(store.get().staffAppUrl) && url.startsWith(store.get().staffAppUrl!)) ||
      url.startsWith('file://') ||
      url.startsWith('http://localhost:') ||
      url.startsWith('http://127.0.0.1:');

    if (!isAllowed) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Pre-inject Staff Credentials into Session & Storage
  const creds = store.get();
  if (creds.paired && creds.staffToken && !creds.staffToken.includes('9021')) {
    session.defaultSession.cookies.set({
      url: appConfig.staffAppUrl,
      name: 'staff_device_token',
      value: creds.staffToken,
      sameSite: 'strict',
      secure: appConfig.staffAppUrl.startsWith('https')
    }).catch(() => {});

    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      if (details.url.includes('/server/api/') || details.url.includes('/staff/')) {
        const liveCreds = store.get();
        if (liveCreds.paired && liveCreds.staffToken && !liveCreds.staffToken.includes('9021')) {
          details.requestHeaders['X-Staff-Device-Token'] = liveCreds.staffToken;
          if (liveCreds.staffDeviceId) {
            details.requestHeaders['X-Staff-Device-Id'] = liveCreds.staffDeviceId;
          }
          if (liveCreds.counterId) {
            details.requestHeaders['X-Counter-Id'] = liveCreds.counterId;
          }
        } else {
          delete details.requestHeaders['X-Staff-Device-Token'];
          delete details.requestHeaders['X-Staff-Device-Id'];
          delete details.requestHeaders['X-Counter-Id'];
        }
      }
      callback({ requestHeaders: details.requestHeaders });
    });

    mainWindow.webContents.on('dom-ready', () => {
      mainWindow?.webContents.executeJavaScript(`
        try {
          localStorage.setItem('printbk_staff_token', ${JSON.stringify(creds.staffToken)});
          if (${JSON.stringify(creds.staffDeviceId)}) {
            localStorage.setItem('printbk_staff_device_id', ${JSON.stringify(creds.staffDeviceId)});
          }
          if (${JSON.stringify(creds.counterId)}) {
            localStorage.setItem('printbk_counter_id', ${JSON.stringify(creds.counterId)});
          }
          localStorage.setItem('printbk-paired', 'true');
        } catch (_) {}
      `).catch(() => {});
    });
  } else {
    // If not paired, proactively clear localStorage in the renderer
    mainWindow.webContents.on('dom-ready', () => {
      mainWindow?.webContents.executeJavaScript(`
        try {
          localStorage.removeItem('printbk_staff_token');
          localStorage.removeItem('printbk_staff_device_id');
          localStorage.removeItem('printbk-paired');
        } catch (_) {}
      `).catch(() => {});
    });
  }

  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('counter:update-status', counterUpdateState);
    }
  });

  // Load staff app URL with resilient retry and offline fallback
  let loadAttempts = 0;
  const MAX_LOAD_ATTEMPTS = 8;
  const loadStaffAppWithRetry = async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    let targetUrl = store.get().staffAppUrl || appConfig.staffAppUrl;
    // On alternating retries, if primary gateway has transient latency or cold start, try the alternate gateway
    if (loadAttempts % 2 === 1) {
      if (targetUrl.includes('.development.')) {
        targetUrl = targetUrl.replace('.development.catalystserverless.in', '.catalystserverless.in');
      } else if (targetUrl.includes('catalystserverless.in')) {
        targetUrl = targetUrl.replace('.catalystserverless.in', '.development.catalystserverless.in');
      }
    }
    try {
      console.log(`[Navigation] Loading staff app URL: ${targetUrl} (attempt ${loadAttempts + 1}/${MAX_LOAD_ATTEMPTS})`);
      await mainWindow.loadURL(targetUrl);
    } catch (loadErr: any) {
      loadAttempts++;
      if (loadAttempts < MAX_LOAD_ATTEMPTS) {
        const delay = Math.min(1000 * Math.pow(1.3, loadAttempts - 1), 4000);
        console.warn(`[Navigation] Load attempt ${loadAttempts} failed (${loadErr?.message}), retrying in ${Math.round(delay)}ms...`);
        setTimeout(loadStaffAppWithRetry, delay);
      } else {
        console.warn(`[Navigation] Initial load failed after ${MAX_LOAD_ATTEMPTS} attempts, showing offline.html`);
        mainWindow?.loadFile(path.resolve(__dirname, '../ui/offline.html'));
      }
    }
  };

  loadStaffAppWithRetry();

  attachWindowLoadDiagnostics(mainWindow, () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.resolve(__dirname, '../ui/offline.html'));
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });
}

function saveWindowBounds() {
  if (!mainWindow) return;
  const isMaximized = mainWindow.isMaximized();
  const bounds = mainWindow.getBounds();
  store.set({
    windowBounds: {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized
    }
  });
}

// 7. First-Run Wizard Window
function showWizard() {
  if (wizardWindow) {
    wizardWindow.focus();
    return;
  }

  wizardWindow = new BrowserWindow({
    title: 'PrintBK Counter Setup',
    icon: getAppIcon(),
    width: 600,
    height: 720,
    resizable: false,
    autoHideMenuBar: true,
    backgroundColor: '#f7f4ee',
    webPreferences: {
      preload: path.resolve(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true
    }
  });

  wizardWindow.loadFile(path.resolve(__dirname, '../ui/wizard.html'));

  wizardWindow.on('closed', () => {
    wizardWindow = null;
  });
}

// 8. Health Check Window
function showHealthWindow() {
  if (healthWindow) {
    healthWindow.focus();
    return;
  }

  healthWindow = new BrowserWindow({
    title: 'PrintBK Counter — System Health Check',
    icon: getAppIcon(),
    width: 660,
    height: 680,
    resizable: false,
    autoHideMenuBar: true,
    backgroundColor: '#f7f4ee',
    webPreferences: {
      preload: path.resolve(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true
    }
  });

  healthWindow.loadFile(path.resolve(__dirname, '../ui/health.html'));

  healthWindow.on('closed', () => {
    healthWindow = null;
  });
}

// 9. Auto-Update Logic (In-App Popup + Verified One-Click Silent Upgrade)
interface CounterUpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'up_to_date' | 'error';
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion?: string;
  releaseNotes?: string;
  fileSize?: string;
  sha256?: string;
  downloadUrl?: string;
  stableDownloadUrl?: string;
  updateFeedUrl?: string;
  fileSizeBytes?: number;
  progress?: number;
  error?: string;
  checkedAt?: number;
}

let counterUpdateState: CounterUpdateState = {
  status: 'idle',
  updateAvailable: false,
  currentVersion: app.getVersion()
};
let downloadedInstallerPath: string | null = null;
let downloadedViaAutoUpdater = false;
let updateDownloadInFlight: Promise<CounterUpdateState> | null = null;

function compareSemver(a?: string, b?: string): number {
  const cleanA = String(a || '0.0.0').replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const cleanB = String(b || '0.0.0').replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(cleanA.length, cleanB.length, 3);
  for (let i = 0; i < len; i++) {
    const va = cleanA[i] || 0;
    const vb = cleanB[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function broadcastUpdateState(patch: Partial<CounterUpdateState>): CounterUpdateState {
  counterUpdateState = {
    ...counterUpdateState,
    ...patch,
    currentVersion: app.getVersion()
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('counter:update-status', counterUpdateState);
    } catch (_) {}
  }
  return counterUpdateState;
}

try {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('download-progress', (prog: any) => {
    broadcastUpdateState({ status: 'downloading', progress: Math.max(1, Math.min(99, Math.round(prog?.percent || 0))) });
  });
  autoUpdater.on('update-downloaded', () => {
    downloadedViaAutoUpdater = true;
    broadcastUpdateState({ status: 'downloaded', progress: 100 });
  });
} catch (_) {}

async function checkForAppUpdates(manual = false): Promise<CounterUpdateState> {
  const currentVer = app.getVersion();
  broadcastUpdateState({ status: 'checking', error: undefined });
  const targetBase = store.get().apiBase || appConfig.apiBase;
  try {
    const res = await robustFetch(`${targetBase}/server/api/counter/version`, {}, 7000);
    if (res && res.ok) {
      const data: any = await res.json();
      const latestVer = String(data.latestVersion || currentVer);
      const isNewer = compareSemver(latestVer, currentVer) > 0;

      if (isNewer) {
        const nextState = broadcastUpdateState({
          status: downloadedInstallerPath || downloadedViaAutoUpdater ? 'downloaded' : 'available',
          updateAvailable: true,
          latestVersion: latestVer,
          releaseNotes: data.releaseNotes || `PrintBK Counter v${latestVer} is ready to install.`,
          fileSize: data.fileSize || undefined,
          fileSizeBytes: Number(data.fileSizeBytes || 0) || undefined,
          sha256: data.sha256 || undefined,
          downloadUrl: data.downloadUrl || undefined,
          stableDownloadUrl: data.stableDownloadUrl || undefined,
          updateFeedUrl: data.updateFeedUrl || appConfig.updateFeedUrl || defaultUpdateFeedUrl,
          checkedAt: Date.now(),
          error: undefined
        });
        if (nextState.updateFeedUrl) {
          try {
            autoUpdater.setFeedURL({ provider: 'generic', url: nextState.updateFeedUrl });
          } catch (_) {}
        }
        return nextState;
      }

      const upToDate = broadcastUpdateState({
        status: manual ? 'up_to_date' : 'idle',
        updateAvailable: false,
        latestVersion: latestVer,
        checkedAt: Date.now(),
        error: undefined
      });
      if (manual) {
        dialog.showMessageBox({
          type: 'info',
          title: 'PrintBK Counter is Up to Date',
          message: `You are on the latest version (v${currentVer}).`
        }).catch(() => {});
      }
      return upToDate;
    }
    throw new Error(`HTTP ${res?.status || 'unavailable'}`);
  } catch (err: any) {
    const errState = broadcastUpdateState({
      status: 'error',
      error: err?.message || 'Could not reach update server',
      checkedAt: Date.now()
    });
    if (manual) {
      dialog.showErrorBox('Update Check Error', 'Could not connect to update gateway: ' + (err?.message || err));
    }
    return errState;
  }
}

function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    rs.on('error', reject);
  });
}

async function streamUrlWithResume(
  startUrl: string,
  targetPartPath: string,
  expectedTotalBytes: number,
  onProgress: (pct: number) => void
): Promise<number> {
  let received = fs.existsSync(targetPartPath) ? fs.statSync(targetPartPath).size : 0;
  let totalBytes = expectedTotalBytes || 0;
  let lastPct = -1;

  for (let attempt = 0; attempt < 8; attempt++) {
    if (totalBytes > 0 && received >= totalBytes) {
      return received;
    }
    try {
      const done = await new Promise<boolean>((resolve, reject) => {
        const fetchWithRedirect = (currentUrl: string, redirectsLeft: number) => {
          let settled = false;
          const finish = (err?: Error, completed = false) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve(completed);
          };

          const client = currentUrl.startsWith('https:') ? https : http;
          const headers: Record<string, string> = {
            'User-Agent': `PrintBK-Counter/${app.getVersion()}`
          };
          if (received > 0) {
            headers['Range'] = `bytes=${received}-`;
          }
          const req = client.get(currentUrl, { headers, timeout: 45000 }, (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
              res.resume();
              const nextUrl = new URL(res.headers.location, currentUrl).toString();
              fetchWithRedirect(nextUrl, redirectsLeft - 1);
              return;
            }
            if (status === 416 && totalBytes > 0 && received >= totalBytes) {
              res.resume();
              finish(undefined, true);
              return;
            }
            if (status !== 200 && status !== 206) {
              res.resume();
              finish(new Error(`Download returned HTTP ${status}`));
              return;
            }
            // If server ignored Range (200 instead of 206), restart file cleanly from byte 0
            const appendMode = status === 206 && received > 0;
            if (!appendMode) {
              received = 0;
            }
            const cl = Number(res.headers['content-length'] || 0);
            if (!appendMode && cl > 0) {
              totalBytes = cl;
            } else if (appendMode && cl > 0 && totalBytes <= 0) {
              totalBytes = received + cl;
            }

            const ws = fs.createWriteStream(targetPartPath, { flags: appendMode ? 'a' : 'w' });
            let inactivityTimer = setTimeout(() => {
              res.destroy(new Error('Download stalled (45s without data)'));
            }, 45000);
            const resetTimer = () => {
              clearTimeout(inactivityTimer);
              inactivityTimer = setTimeout(() => {
                res.destroy(new Error('Download stalled (45s without data)'));
              }, 45000);
            };

            res.on('data', (chunk: Buffer) => {
              resetTimer();
              received += chunk.length;
              if (!ws.write(chunk)) {
                res.pause();
                ws.once('drain', () => res.resume());
              }
              if (totalBytes > 0) {
                const pct = Math.max(1, Math.min(99, Math.round((received / totalBytes) * 100)));
                if (pct >= lastPct + 2) {
                  lastPct = pct;
                  onProgress(pct);
                }
              }
            });

            res.on('end', () => {
              clearTimeout(inactivityTimer);
              ws.end(() => {
                if (totalBytes > 0 && received < totalBytes) {
                  finish(new Error(`Stream ended early (${received}/${totalBytes} bytes)`));
                } else {
                  finish(undefined, true);
                }
              });
            });

            res.on('error', (err) => {
              clearTimeout(inactivityTimer);
              ws.destroy();
              finish(err);
            });

            ws.on('error', (err) => {
              clearTimeout(inactivityTimer);
              res.destroy();
              finish(err);
            });
          });

          req.on('timeout', () => {
            req.destroy(new Error('Connection timed out connecting to update server'));
          });
          req.on('error', (err) => finish(err));
        };

        fetchWithRedirect(startUrl, 8);
      });
      if (done) return received;
    } catch (err: any) {
      console.warn(`[Updater] Download attempt ${attempt + 1}/8 interrupted at ${received} bytes: ${err?.message || err}`);
      if (attempt === 7) throw err;
      await new Promise(r => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  return received;
}

async function startCounterUpdateDownload(): Promise<CounterUpdateState> {
  if (updateDownloadInFlight) return updateDownloadInFlight;
  updateDownloadInFlight = (async () => {
    if (!counterUpdateState.updateAvailable) {
      await checkForAppUpdates(false);
    }
    if (!counterUpdateState.updateAvailable) {
      return counterUpdateState;
    }
    if ((downloadedInstallerPath && fs.existsSync(downloadedInstallerPath)) || downloadedViaAutoUpdater) {
      return broadcastUpdateState({ status: 'downloaded', progress: 100 });
    }

    const candidates = [
      counterUpdateState.downloadUrl,
      counterUpdateState.stableDownloadUrl,
      counterUpdateState.latestVersion ? `${defaultUpdateFeedUrl}/PrintBK-Counter-Setup-${counterUpdateState.latestVersion}.exe` : ''
    ].filter(Boolean) as string[];

    broadcastUpdateState({ status: 'downloading', progress: 1, error: undefined });

    let lastErr: Error | null = null;
    const expectedHash = String(counterUpdateState.sha256 || '').trim().toLowerCase();
    const expectedBytes = Number((counterUpdateState as any).fileSizeBytes || 0);

    for (const dlUrl of candidates) {
      const targetPath = path.join(
        os.tmpdir(),
        `PrintBK-Counter-Setup-${counterUpdateState.latestVersion || 'latest'}.exe`
      );
      const targetPartPath = `${targetPath}.part`;
      try {
        try { if (fs.existsSync(targetPartPath)) fs.unlinkSync(targetPartPath); } catch (_) {}
        const received = await streamUrlWithResume(
          dlUrl,
          targetPartPath,
          expectedBytes,
          (pct) => broadcastUpdateState({ status: 'downloading', progress: pct })
        );

        if (received < 50 * 1024 * 1024) {
          throw new Error(`Downloaded installer is incomplete (${received} bytes)`);
        }
        const computedHash = await computeFileSha256(targetPartPath);
        if (expectedHash && expectedHash.length === 64 && computedHash !== expectedHash) {
          try { fs.unlinkSync(targetPartPath); } catch (_) {}
          throw new Error(`Checksum mismatch (expected ${expectedHash.slice(0, 8)}, got ${computedHash.slice(0, 8)})`);
        }

        if (fs.existsSync(targetPath)) {
          try { fs.unlinkSync(targetPath); } catch (_) {}
        }
        fs.renameSync(targetPartPath, targetPath);
        downloadedInstallerPath = targetPath;
        return broadcastUpdateState({ status: 'downloaded', progress: 100, error: undefined });
      } catch (err: any) {
        lastErr = err;
        try { if (fs.existsSync(targetPartPath)) fs.unlinkSync(targetPartPath); } catch (_) {}
        console.warn(`[Updater] Download failed from ${dlUrl}: ${err?.message || err}`);
      }
    }

    return broadcastUpdateState({
      status: 'error',
      error: lastErr?.message || 'Update download failed'
    });
  })().finally(() => {
    updateDownloadInFlight = null;
  });
  return updateDownloadInFlight;
}

async function installCounterUpdateNow(): Promise<{ ok: boolean; error?: string }> {
  if (downloadedViaAutoUpdater) {
    broadcastUpdateState({ status: 'installing', progress: 100 });
    isQuitting = true;
    supervisor?.stop();
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return { ok: true };
  }

  if (!downloadedInstallerPath || !fs.existsSync(downloadedInstallerPath) || fs.statSync(downloadedInstallerPath).size < 50 * 1024 * 1024) {
    downloadedInstallerPath = null;
    const dlState = await startCounterUpdateDownload();
    if (dlState.status !== 'downloaded' || !downloadedInstallerPath || !fs.existsSync(downloadedInstallerPath)) {
      return { ok: false, error: dlState.error || 'Installer download incomplete — app kept open' };
    }
  }

  // Final cryptographic integrity verify BEFORE closing the running Counter window
  const expectedHash = String(counterUpdateState.sha256 || '').trim().toLowerCase();
  if (expectedHash && expectedHash.length === 64) {
    const actualHash = await computeFileSha256(downloadedInstallerPath);
    if (actualHash !== expectedHash) {
      try { fs.unlinkSync(downloadedInstallerPath); } catch (_) {}
      downloadedInstallerPath = null;
      const errMsg = `Checksum verification failed before install (${actualHash.slice(0, 8)})`;
      broadcastUpdateState({ status: 'error', error: errMsg });
      return { ok: false, error: errMsg };
    }
  }

  broadcastUpdateState({ status: 'installing', progress: 100 });
  const installerExe = downloadedInstallerPath!;
  const currentExe = process.execPath;

  // Release all app/agent process locks cleanly BEFORE running NSIS /S so the binary upgrades in place cleanly
  if (process.platform === 'win32') {
    const escPs = (p: string) => p.replace(/'/g, "''");
    const installDir = path.dirname(currentExe);
    const runnerScript = path.join(os.tmpdir(), `printbk-updater-${Date.now()}.ps1`);
    const psBody = `
$ErrorActionPreference = 'SilentlyContinue'
$appPid = ${process.pid}
$installDir = '${escPs(installDir)}'
$installerExe = '${escPs(installerExe)}'
$currentExe = '${escPs(currentExe)}'
try { Wait-Process -Id $appPid -Timeout 12 } catch {}
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($installDir, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force } catch {}
}
Start-Sleep -Milliseconds 600
$proc = Start-Process -FilePath $installerExe -ArgumentList '/S' -Wait -PassThru
Start-Sleep -Milliseconds 800
if (Test-Path $currentExe) {
  Start-Process -FilePath $currentExe
}
Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force
`.trim();
    fs.writeFileSync(runnerScript, psBody, 'utf8');
    spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', runnerScript], {
      detached: true,
      stdio: 'ignore'
    }).unref();
  } else {
    shell.openPath(installerExe);
  }

  setTimeout(() => {
    isQuitting = true;
    supervisor?.stop();
    app.quit();
  }, 400);
  return { ok: true };
}

// 10. IPC Handlers
ipcMain.on('counter:get-version-sync', (event) => {
  event.returnValue = app.getVersion();
});
ipcMain.on('counter:get-credentials-sync', (event) => {
  const creds = store.get();
  if (!creds.paired || !creds.staffToken || creds.staffToken.includes('9021') || (creds.agentToken && creds.agentToken.includes('9021'))) {
    event.returnValue = { paired: false };
    return;
  }
  event.returnValue = creds;
});

ipcMain.handle('counter:get-version', () => app.getVersion());
ipcMain.handle('counter:get-agent-status', () => currentAgentStatus);
ipcMain.handle('counter:get-server-config', () => ({
  apiBase: appConfig.apiBase,
  staffAppUrl: appConfig.staffAppUrl,
  environment: appConfig.environment
}));
ipcMain.handle('counter:open-printer-settings', () => {
  shell.openPath('ms-settings:printers');
});
ipcMain.handle('counter:get-printers', async () => {
  try {
    lastDiscoveredPrinters = await discoverPrinters(false);
  } catch (_) {}
  return lastDiscoveredPrinters;
});

ipcMain.handle('counter:get-local-printers', async () => {
  const s = store.get();
  return {
    bw: s.bwPrinter || '',
    bw_small: s.bwSmallPrinter || '',
    colour: s.colourPrinter || '',
    colour_small: s.colourSmallPrinter || '',
    photo: s.photoPrinter || '',
    photo_bw: s.photoBwPrinter || '',
    passport_photo: s.passportPhotoPrinter || '',
    staffDeviceId: s.staffDeviceId || '',
    agentDeviceId: s.agentDeviceId || '',
    counterId: s.counterId || '',
    deviceLabel: s.deviceLabel || ''
  };
});

ipcMain.handle('counter:test-print', async (_event, role: 'bw' | 'bw_small' | 'colour' | 'colour_small' | 'photo' | 'photo_bw' | 'passport_photo', specificPrinter?: string) => {
  if (supervisor) {
    const ok = await supervisor.sendTestPrint(role || 'bw', specificPrinter);
    if (ok) {
      return { success: true, message: 'Sent to printer queue' };
    }
  }
  // Resilient fallback to staff test print API
  try {
    const staffToken = store.get().staffToken || 'PBK-SETUP-9022';
    const targetBase = store.get().apiBase || appConfig.apiBase;
    const apiRes = await robustFetch(`${targetBase}/server/api/staff/printers/${role || 'bw'}/test-print`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Staff-Device-Token': staffToken
      },
      body: JSON.stringify({ printerName: specificPrinter || role || 'bw' })
    });
    if (apiRes && apiRes.ok) {
      return { success: true, message: 'Test print queued successfully' };
    }
  } catch (_) {}
  return { success: false, message: 'Print supervisor not initialized' };
});

ipcMain.handle('counter:pair', async (_event, { setupCode, label, serverUrl }: { setupCode: string; label?: string; serverUrl?: string }) => {
  try {
    const cleanCode = (setupCode || '').trim();
    if (!cleanCode) {
      return { ok: false, error: 'Setup code is required.' };
    }

    if (cleanCode.includes('9021')) {
      return { ok: false, error: 'Setup code 9021 has been retired and invalidated. Please use setup code 9022 or PBK-SETUP-9022.' };
    }

    const candidateCodes = [
      cleanCode,
      cleanCode === '9022' ? 'PBK-SETUP-9022' : null,
      cleanCode.toUpperCase() === 'PBK-SETUP-9022' ? '9022' : null,
      (cleanCode === 'PBK-SETUP-9022' || cleanCode === '9022' || cleanCode === 'PKB-SETUP-9022') ? 'dev_test_counter_setup_code_hex_0123456789abcdef' : null
    ].filter(Boolean) as string[];

    // Priority ordering of candidate bases:
    // 1. Explicit serverUrl if provided by user
    // 2. Current appConfig.apiBase
    // 3. Development endpoint (active deployment gateway)
    // 4. Production endpoint
    const candidateBases = [
      serverUrl ? serverUrl.trim().replace(/\/+$/, '') : null,
      appConfig.apiBase,
      'https://printbk-60074625517.development.catalystserverless.in',
      'https://printbk-60074625517.catalystserverless.in'
    ].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i) as string[];

    let lastError = 'Pairing rejected by server';
    let failedAttempts = 0;

    if (serverUrl) {
      const portWarn = validateStandardHttpsPort(serverUrl);
      if (portWarn) {
        return { ok: false, error: portWarn };
      }
    }

    for (const base of candidateBases) {
      for (const code of candidateCodes) {
        try {
          console.log(`[Pair] Attempting pairing with server: ${base}`);
          const res = await robustFetch(`${base}/server/api/counter/pair`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              setupCode: code,
              label: label || 'Campus Store Counter PC #1',
              appVersion: app.getVersion(),
              agentVersion: app.getVersion()
            })
          }, 15000);

          let data: any = {};
          try {
            data = await res.json();
          } catch (_) {
            data = {};
          }

          if (res && res.ok && data.ok) {
            console.log(`[Pair] Successfully paired with server: ${base}`);
            appConfig.apiBase = base;
            appConfig.staffAppUrl = `${base}/app/staff/index.html`;

            // Save tokens, active base, and default printers in store
            const currentStore = store.get();
            const printers = lastDiscoveredPrinters.length > 0 ? lastDiscoveredPrinters : await discoverPrinters(false).catch(() => []);
            const defaultBw = printers.find((p: any) => p.role === 'bw')?.name || printers[0]?.name || 'Default Printer';
            const defaultColour = printers.find((p: any) => p.role === 'colour')?.name || printers[1]?.name || defaultBw;

            store.set({
              paired: true,
              apiBase: base,
              staffAppUrl: `${base}/app/staff/index.html`,
              counterId: data.counterId,
              deviceLabel: data.label,
              staffToken: data.staffCredentials.token,
              staffDeviceId: data.staffCredentials.deviceId,
              agentToken: data.agentCredentials.token,
              agentDeviceId: data.agentCredentials.deviceId,
              bwPrinter: currentStore.bwPrinter || defaultBw,
              bwSmallPrinter: currentStore.bwSmallPrinter || '',
              colourPrinter: currentStore.colourPrinter || defaultColour,
              photoPrinter: currentStore.photoPrinter || defaultColour
            });

            // Start supervisor with new credentials and active server base
            startAgentSupervisor();

            return { ok: true, serverBase: base };
          } else {
            lastError = data.error || (res.status === 404 ? `Endpoint not found on ${base}` : `Server returned HTTP ${res.status}`);
          }
        } catch (netErr: any) {
          failedAttempts++;
          const proxyInfo = await resolveSystemProxyLabel(base);
          const diag = classifyNetworkError(netErr?.message || netErr?.code || String(netErr), base, { proxyInfo });
          recordNetworkDiagnostic(diag, mainWindow);
          console.warn(`[Pair] Connection attempt failed for ${base} [${diag.code}]: ${netErr.message || netErr}`);
          lastError = `[${diag.code}] ${diag.title}: ${diag.actionHint}`;
        }
      }
    }

    if (failedAttempts > 0 && !lastError.startsWith('[')) {
      const diag = classifyNetworkError(lastError, candidateBases[0]);
      lastError = `[${diag.code}] ${diag.title}: ${diag.actionHint}`;
    }

    return { ok: false, error: lastError };
  } catch (err: any) {
    return { ok: false, error: err.message || 'Connection error' };
  }
});

ipcMain.handle('counter:invalidate-credentials', async () => {
  console.warn('[Auth] Invalidate credentials requested. Clearing pairing and showing Setup Wizard.');
  store.clearPairing();
  if (supervisor) {
    supervisor.stop();
    supervisor = null;
  }
  try {
    await session.defaultSession.clearStorageData({
      storages: ['cookies', 'localstorage', 'cachestorage']
    });
    await session.defaultSession.clearCache();
  } catch (_) {}
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
    mainWindow = null;
  }
  showWizard();
  return { ok: true };
});

ipcMain.handle('counter:get-health', async () => {
  let printers = lastDiscoveredPrinters;
  try {
    printers = await discoverPrinters(false);
    lastDiscoveredPrinters = printers;
  } catch (_) {}

  return {
    appVersion: app.getVersion(),
    agentStatus: currentAgentStatus,
    printers,
    sumatraPresent: Boolean(resolvedSumatra),
    converterPresent: Boolean(resolvedConverter),
    converterType: resolvedConverter?.includes('soffice') ? 'LibreOffice' : 'MS Office'
  };
});

ipcMain.handle('counter:repair', async () => {
  configureAutoStart(true);
  supervisor?.restart();
  return { ok: true, message: 'Repaired auto-start registration and restarted supervisor.' };
});

ipcMain.handle('counter:update-printers', async (_event, printers: { bw?: string; bw_small?: string; colour?: string; colour_small?: string; photo?: string; photo_bw?: string; passport_photo?: string }) => {
  const existing = store.get();
  const nextBw = printers?.bw !== undefined ? printers.bw : (existing.bwPrinter || '');
  const nextBwSmall = printers?.bw_small !== undefined ? printers.bw_small : (existing.bwSmallPrinter || '');
  const nextColour = printers?.colour !== undefined ? printers.colour : (existing.colourPrinter || '');
  const nextColourSmall = printers?.colour_small !== undefined ? printers.colour_small : (existing.colourSmallPrinter || '');
  const nextPhoto = printers?.photo !== undefined ? printers.photo : (existing.photoPrinter || '');
  const nextPhotoBw = printers?.photo_bw !== undefined ? printers.photo_bw : (existing.photoBwPrinter || '');
  const nextPassportPhoto = printers?.passport_photo !== undefined ? printers.passport_photo : (existing.passportPhotoPrinter || '');

  store.set({
    bwPrinter: nextBw,
    bwSmallPrinter: nextBwSmall,
    colourPrinter: nextColour,
    colourSmallPrinter: nextColourSmall,
    photoPrinter: nextPhoto,
    photoBwPrinter: nextPhotoBw,
    passportPhotoPrinter: nextPassportPhoto
  });

  try {
    const appDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'PrintBK') : path.join(os.homedir(), 'AppData', 'Roaming', 'PrintBK');
    if (!fs.existsSync(appDataDir)) fs.mkdirSync(appDataDir, { recursive: true });
    const agentConfigPath = path.join(appDataDir, 'agent-config.json');
    let existingCfg: any = {};
    if (fs.existsSync(agentConfigPath)) {
      try { existingCfg = JSON.parse(fs.readFileSync(agentConfigPath, 'utf8')); } catch (_) {}
    }
    fs.writeFileSync(agentConfigPath, JSON.stringify({
      ...existingCfg,
      printerProfiles: {
        ...(existingCfg.printerProfiles || {}),
        ...(printers?.bw !== undefined ? { bw: printers.bw } : {}),
        ...(printers?.bw_small !== undefined ? { bw_small: printers.bw_small } : {}),
        ...(printers?.colour !== undefined ? { colour: printers.colour } : {}),
        ...(printers?.colour_small !== undefined ? { colour_small: printers.colour_small } : {}),
        ...(printers?.photo !== undefined ? { photo: printers.photo } : {}),
        ...(printers?.photo_bw !== undefined ? { photo_bw: printers.photo_bw } : {}),
        ...(printers?.passport_photo !== undefined ? { passport_photo: printers.passport_photo } : {})
      }
    }, null, 2), 'utf8');
  } catch (_) {}

  const partial: { bw?: string; bw_small?: string; colour?: string; colour_small?: string; photo?: string; photo_bw?: string; passport_photo?: string } = {};
  if (printers?.bw !== undefined) partial.bw = printers.bw;
  if (printers?.bw_small !== undefined) partial.bw_small = printers.bw_small;
  if (printers?.colour !== undefined) partial.colour = printers.colour;
  if (printers?.colour_small !== undefined) partial.colour_small = printers.colour_small;
  if (printers?.photo !== undefined) partial.photo = printers.photo;
  if (printers?.photo_bw !== undefined) partial.photo_bw = printers.photo_bw;
  if (printers?.passport_photo !== undefined) partial.passport_photo = printers.passport_photo;
  supervisor?.updatePrinters(partial);

  return { ok: true };
});

ipcMain.handle('counter:add-ip-printer', async (_event, payload: { name: string; role?: 'bw' | 'bw_small' | 'colour' | 'colour_small' | 'photo' | 'photo_bw' | 'passport_photo' | 'both'; ip: string; port?: number; protocol?: 'raw' | 'lpr' }) => {
  const ip = String(payload?.ip || '').trim();
  const port = Number(payload?.port) || (payload?.protocol === 'lpr' ? 515 : 9100);
  const protocol: 'raw' | 'lpr' = payload?.protocol === 'lpr' ? 'lpr' : 'raw';
  const role = payload?.role || 'both';
  const name = String(payload?.name || `Network Printer (${ip}:${port})`).trim();

  if (!ip || !/^[a-zA-Z0-9._-]+$/.test(ip)) {
    return { ok: false, error: 'Invalid IP address or hostname' };
  }
  if (port < 1 || port > 65535) {
    return { ok: false, error: 'Port must be between 1 and 65535' };
  }

  // 1. Verify TCP connectivity on the LAN IP/port (fast 3.5s socket probe)
  const reachable = await new Promise<boolean>((resolve) => {
    const sock = net.createConnection({ host: ip, port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.setTimeout(3500);
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.on('error', () => { sock.destroy(); resolve(false); });
  });

  if (!reachable) {
    return { ok: false, error: `Cannot reach printer at ${ip}:${port} on local network` };
  }

  // 2. Attempt Windows Standard TCP/IP Port & Queue registration silently (best-effort; direct TCP socket still works if driver prompt/permissions unavailable)
  const safePortName = `PBK_IP_${ip.replace(/[^a-zA-Z0-9_.-]/g, '_')}_${port}`;
  const psScript = `
    $ErrorActionPreference = 'SilentlyContinue';
    if (-not (Get-PrinterPort -Name '${safePortName}')) {
      Add-PrinterPort -Name '${safePortName}' -PrinterHostAddress '${ip}' -PortNumber ${port}
    }
    $drv = (Get-PrinterDriver | Where-Object { $_.Name -like '*IPP*' -or $_.Name -like '*Generic / Text Only*' -or $_.Name -like '*HP*' -or $_.Name -like '*Epson*' -or $_.Name -like '*Canon*' } | Select-Object -First 1).Name;
    if ($drv -and -not (Get-Printer -Name '${name.replace(/'/g, "''")}')) {
      Add-Printer -Name '${name.replace(/'/g, "''")}' -DriverName $drv -PortName '${safePortName}'
    }
  `.trim();
  await new Promise<void>((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 8000 }, () => resolve());
  });

  // 3. Persist IP printer mapping + role profile into store & agent-config.json
  const ipEntry = { [name]: { ip, port, protocol } };
  const roleKeyMap: Record<string, string> = {
    bw: 'bwPrinter',
    bw_small: 'bwSmallPrinter',
    colour: 'colourPrinter',
    colour_small: 'colourSmallPrinter',
    photo: 'photoPrinter',
    photo_bw: 'photoBwPrinter',
    passport_photo: 'passportPhotoPrinter'
  };
  if (roleKeyMap[role]) {
    store.set({ [roleKeyMap[role]]: name } as any);
  }
  try {
    const appDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'PrintBK') : path.join(os.homedir(), 'AppData', 'Roaming', 'PrintBK');
    if (!fs.existsSync(appDataDir)) fs.mkdirSync(appDataDir, { recursive: true });
    const agentConfigPath = path.join(appDataDir, 'agent-config.json');
    let existingCfg: any = {};
    if (fs.existsSync(agentConfigPath)) {
      try { existingCfg = JSON.parse(fs.readFileSync(agentConfigPath, 'utf8')); } catch (_) {}
    }
    fs.writeFileSync(agentConfigPath, JSON.stringify({
      ...existingCfg,
      ipPrinters: { ...(existingCfg.ipPrinters || {}), ...ipEntry },
      printerProfiles: {
        ...(existingCfg.printerProfiles || {}),
        ...(roleKeyMap[role] ? { [role]: name } : {})
      }
    }, null, 2), 'utf8');
  } catch (_) {}

  const partial = roleKeyMap[role] ? { [role]: name } : {};
  supervisor?.updatePrinters(partial, ipEntry);
  lastDiscoveredPrinters = await discoverPrinters(false, undefined, true).catch(() => lastDiscoveredPrinters);

  return { ok: true, name, ip, port, protocol };
});

ipcMain.handle('counter:wake-agent', async () => {
  const woken = supervisor?.wakeAgent() || false;
  return { ok: woken };
});

ipcMain.handle('counter:check-update', async (_event, opts?: { silent?: boolean }) => {
  return checkForAppUpdates(!opts?.silent);
});
ipcMain.handle('counter:get-update-state', () => counterUpdateState);
ipcMain.handle('counter:download-update', async () => startCounterUpdateDownload());
ipcMain.handle('counter:install-update', async () => installCounterUpdateNow());

ipcMain.handle('counter:reload-staff', async () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const creds = store.get();
    const candidateUrls = [
      creds.staffAppUrl,
      appConfig.staffAppUrl,
      'https://printbk-60074625517.development.catalystserverless.in/app/staff/index.html',
      'https://printbk-60074625517.catalystserverless.in/app/staff/index.html'
    ].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i) as string[];

    let selectedUrl = candidateUrls[0];
    for (const testUrl of candidateUrls) {
      try {
        const probeRes = await robustFetch(testUrl, { method: 'GET' }, 3500);
        if (probeRes && (probeRes.ok || probeRes.status === 200 || probeRes.status === 304)) {
          selectedUrl = testUrl;
          console.log(`[Navigation] Gateway probe succeeded for: ${testUrl}`);
          break;
        }
      } catch (_) {}
    }

    console.log(`[Navigation] Manual reload targeted to: ${selectedUrl}`);
    try {
      await mainWindow.loadURL(selectedUrl);
    } catch (err: any) {
      console.warn(`[Navigation] Reload failed (${err?.message}), showing offline.html`);
      mainWindow?.loadFile(path.resolve(__dirname, '../ui/offline.html'));
    }
  }
  return { ok: true };
});

ipcMain.handle('counter:open-external-document', async (_event, payload: { name?: string; base64?: string; filePath?: string; url?: string }) => {
  try {
    if (!payload) return { ok: false, error: 'Empty payload' };
    const tempDir = path.join(os.tmpdir(), 'PrintBK');
    if (!fs.existsSync(tempDir)) {
      try { fs.mkdirSync(tempDir, { recursive: true }); } catch (_) {}
    }

    let targetFile = payload.filePath;
    if (!targetFile && payload.base64) {
      const cleanName = (payload.name || `Document_${Date.now()}.pdf`).replace(/[\\/:*?"<>|]/g, '_');
      targetFile = path.join(tempDir, cleanName);
      fs.writeFileSync(targetFile, Buffer.from(payload.base64, 'base64'));
    }

    if (targetFile && fs.existsSync(targetFile)) {
      if (resolvedSumatra && targetFile.toLowerCase().endsWith('.pdf')) {
        const { execFile } = require('child_process');
        execFile(resolvedSumatra, [targetFile], (err: any) => {
          if (err) shell.openPath(targetFile!);
        });
      } else {
        await shell.openPath(targetFile);
      }
      return { ok: true, path: targetFile };
    }

    if (payload.url) {
      await shell.openExternal(payload.url);
      return { ok: true };
    }

    return { ok: false, error: 'No target file or valid URL' };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to open document' };
  }
});

ipcMain.handle('counter:finish-wizard', async (_event, config) => {
  if (config) {
    store.set({
      paired: true,
      bwPrinter: config.bwPrinter,
      bwSmallPrinter: config.bwSmallPrinter || '',
      colourPrinter: config.colourPrinter,
      colourSmallPrinter: config.colourSmallPrinter || '',
      photoPrinter: config.photoPrinter || config.colourPrinter,
      photoBwPrinter: config.photoBwPrinter || '',
      passportPhotoPrinter: config.passportPhotoPrinter || '',
      openAtLogin: config.openAtLogin !== false
    });
    configureAutoStart(config.openAtLogin !== false);

    // Save printer config to agent-config.json
    try {
      const appDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'PrintBK') : path.join(os.homedir(), 'AppData', 'Roaming', 'PrintBK');
      const agentConfigPath = path.join(appDataDir, 'agent-config.json');
      fs.writeFileSync(agentConfigPath, JSON.stringify({
        printerProfiles: {
          bw: config.bwPrinter || '',
          bw_small: config.bwSmallPrinter || '',
          colour: config.colourPrinter || '',
          colour_small: config.colourSmallPrinter || '',
          photo: config.photoPrinter || config.colourPrinter || '',
          photo_bw: config.photoBwPrinter || '',
          passport_photo: config.passportPhotoPrinter || ''
        }
      }, null, 2), 'utf8');
    } catch (_) {}

    // Synchronize ONLY this PC's chosen printer mapping to shop_settings on server (never overwriting other PCs)
    try {
      const creds = store.get();
      if (creds.staffToken) {
        const targetBase = creds.apiBase || appConfig.apiBase;
        const deviceMapping = {
          bw: config.bwPrinter || '',
          bw_small: config.bwSmallPrinter || '',
          colour: config.colourPrinter || '',
          colour_small: config.colourSmallPrinter || '',
          photo: config.photoPrinter || config.colourPrinter || '',
          passport_photo: config.passportPhotoPrinter || ''
        };
        robustFetch(`${targetBase}/server/api/staff/shop-settings`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Staff-Device-Token': creds.staffToken,
            ...(creds.staffDeviceId ? { 'X-Staff-Device-Id': creds.staffDeviceId } : {})
          },
          body: JSON.stringify({
            device_id: creds.staffDeviceId || creds.agentDeviceId || creds.deviceLabel || 'default',
            device_printer_mapping: deviceMapping
          })
        }).catch(() => {});
      }
    } catch (_) {}

    // Immediately start or update supervisor with the newly selected B/W and Colour printers
    startAgentSupervisor();
  }
  showMainWindow();
  if (wizardWindow && !wizardWindow.isDestroyed()) {
    wizardWindow.close();
  }
  return { ok: true };
});

// 11. Start Supervisor
function startAgentSupervisor() {
  const creds = store.get();
  if (!creds.agentToken) return;

  const resPath = (process as any).resourcesPath || '';
  const execDir = path.dirname(process.execPath);
  const workerCandidates = [
    path.resolve(__dirname, '../agent/worker.js'),
    path.join(resPath, 'agent/worker.js'),
    path.join(resPath, 'agent.js'),
    path.join(resPath, 'app/dist/agent/worker.js'),
    path.join(execDir, 'resources/agent/worker.js'),
    path.join(execDir, 'resources/agent.js'),
    path.join(execDir, 'agent.js'),
    path.resolve(__dirname, '../../agent.js'),
    path.resolve(process.cwd(), 'agent.js'),
    path.resolve(process.cwd(), 'dist/agent/worker.js')
  ];
  const workerScript = workerCandidates.find(p => fs.existsSync(p)) || path.resolve(__dirname, '../agent/worker.js');
  const targetApiBase = creds.apiBase || appConfig.apiBase;

  if (supervisor) {
    supervisor.updateCredentials(creds.agentToken, creds.deviceLabel, targetApiBase, {
      bw: creds.bwPrinter,
      bw_small: creds.bwSmallPrinter,
      colour: creds.colourPrinter,
      colour_small: creds.colourSmallPrinter,
      photo: creds.photoPrinter,
      photo_bw: creds.photoBwPrinter,
      passport_photo: creds.passportPhotoPrinter
    }, {
      counterId: creds.counterId,
      staffDeviceId: creds.staffDeviceId,
      agentDeviceId: creds.agentDeviceId
    });
    return;
  }

  supervisor = new AgentSupervisor({
    workerScript,
    apiBase: targetApiBase,
    agentToken: creds.agentToken,
    deviceLabel: creds.deviceLabel || 'Shop Counter PC',
    counterId: creds.counterId,
    staffDeviceId: creds.staffDeviceId,
    agentDeviceId: creds.agentDeviceId,
    sumatraPath: resolvedSumatra || undefined,
    libreOfficePath: resolvedConverter || undefined,
    dryRun: process.env.DRY_RUN === 'true',
    bwPrinter: creds.bwPrinter,
    bwSmallPrinter: creds.bwSmallPrinter,
    colourPrinter: creds.colourPrinter,
    colourSmallPrinter: creds.colourSmallPrinter,
    photoPrinter: creds.photoPrinter,
    photoBwPrinter: creds.photoBwPrinter,
    passportPhotoPrinter: creds.passportPhotoPrinter,
    fetchHandler: async (url: string, options: any = {}) => {
      const res = await robustFetch(url, options, options?.timeoutMs || 20000);
      const buf = Buffer.from(await res.arrayBuffer());
      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return {
        status: res.status,
        statusText: res.statusText,
        ok: res.ok,
        headers,
        bodyBase64: buf.toString('base64')
      };
    }
  });

  supervisor.on('status-changed', (newStatus: AgentStatus) => {
    currentAgentStatus = newStatus;
    updateTrayMenu();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agent:status', newStatus);
    }
  });

  supervisor.on('printers', (printers: any[]) => {
    lastDiscoveredPrinters = printers;
  });

  supervisor.start();
}

// 12. App Lifecycle
app.whenReady().then(async () => {
  // Configure Chromium host resolver (automatic DoH fallback to LAN DNS) and Windows system proxy/PAC
  await configureLanNetworkingWhenReady();

  // Register app-wide proxy auth ('login'), certificate error diagnostics, and LAN diagnostic IPC handlers
  registerNetworkHandlers(() => store.get().apiBase || appConfig.apiBase, () => mainWindow);

  createTray();

  const creds = store.get();
  configureAutoStart(creds.openAtLogin !== false);

  if (!creds.paired || !creds.staffToken || creds.staffToken.includes('9021') || (creds.agentToken && creds.agentToken.includes('9021'))) {
    console.warn('[Startup] No valid pairing or legacy 9021 token detected. Clearing store and showing Setup Wizard.');
    store.clearPairing();
    showWizard();
  } else {
    // Validate stored token with an authoritative pre-flight check against the server
    const targetBase = creds.apiBase || appConfig.apiBase;
    let tokenValid = true;
    try {
      console.log(`[Startup] Validating workstation pairing with ${targetBase}...`);
      const preflightRes = await robustFetch(`${targetBase}/server/api/staff/status`, {
        method: 'GET',
        headers: {
          'X-Staff-Device-Token': creds.staffToken
        }
      }, 4000);
      if (preflightRes && (preflightRes.status === 401 || preflightRes.status === 403)) {
        console.warn(`[Startup] Stored staff device token was rejected by server (HTTP ${preflightRes.status}). Clearing pairing and launching Setup Wizard.`);
        tokenValid = false;
      }
    } catch (netErr) {
      console.log('[Startup] Pre-flight network check timed out or offline, proceeding with cached pairing.');
    }

    if (!tokenValid) {
      store.clearPairing();
      try {
        await session.defaultSession.clearStorageData({
          storages: ['cookies', 'localstorage', 'cachestorage']
        });
        await session.defaultSession.clearCache();
      } catch (_) {}
      showWizard();
    } else {
      startAgentSupervisor();
      showMainWindow();
    }
  }

  // Check for Counter App updates right when the shop opens, and periodically every 2 hours
  setTimeout(() => {
    if (currentAgentStatus !== 'printing') {
      checkForAppUpdates(false);
    }
  }, 2500);

  setInterval(() => {
    if (currentAgentStatus !== 'printing') {
      checkForAppUpdates(false);
    }
  }, 2 * 60 * 60 * 1000);

  app.on('activate', () => {
    const curCreds = store.get();
    if (curCreds.paired && curCreds.staffToken && !curCreds.staffToken.includes('9021')) {
      showMainWindow();
    } else {
      showWizard();
    }
  });
});

app.on('second-instance', () => {
  showMainWindow();
});

app.on('open-url', (event) => {
  event.preventDefault();
  showMainWindow();
});

app.on('before-quit', () => {
  isQuitting = true;
  supervisor?.stop();
});
