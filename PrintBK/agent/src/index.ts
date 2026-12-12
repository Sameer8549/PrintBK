import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

function getCleanSpoolDir(fallbackWorkDir: string): string {
  if (process.platform === 'win32') {
    const baseProgData = process.env.ProgramData || 'C:\\ProgramData';
    const basePublic = process.env.PUBLIC || 'C:\\Users\\Public';
    const candidates = [
      path.join(baseProgData, 'PrintBK', 'Spool'),
      path.join(basePublic, 'PrintBK', 'Spool')
    ];
    for (const candidate of candidates) {
      try {
        fs.mkdirSync(candidate, { recursive: true });
        const probe = path.join(candidate, `.probe_${process.pid}_${Date.now()}`);
        fs.writeFileSync(probe, 'ok');
        fs.unlinkSync(probe);
        return candidate;
      } catch (_) {}
    }
  }
  return fallbackWorkDir;
}

function makeCleanOrderFilename(orderNumber: number | string | undefined, role: string, partIdx: number, totalParts: number): string {
  const numStr = orderNumber ? String(orderNumber).replace(/[^a-zA-Z0-9_-]/g, '') : '';
  const roleTag = role === 'colour' ? 'Colour' : role === 'photo' ? 'Photo' : 'BW';
  const base = numStr ? `Order #${numStr}` : 'PrintBK Order';
  const suffix = totalParts > 1 ? ` (${roleTag}-${partIdx})` : ` (${roleTag})`;
  return `${base}${suffix}.pdf`;
}

interface PendingIpcFetch {
  resolve: (res: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const pendingIpcFetches = new Map<string, PendingIpcFetch>();
let ipcFetchListenerRegistered = false;

function ensureIpcFetchListener(): void {
  if (ipcFetchListenerRegistered || typeof process.on !== 'function') return;
  ipcFetchListenerRegistered = true;
  process.on('message', (msg: any) => {
    if (msg?.type === 'net_fetch_response' && msg.id) {
      const pending = pendingIpcFetches.get(msg.id);
      if (!pending) return;
      pendingIpcFetches.delete(msg.id);
      clearTimeout(pending.timer);

      if (msg.error) {
        const err: any = new Error(msg.error);
        if (msg.code) err.code = msg.code;
        pending.reject(err);
        return;
      }

      const r = msg.result;
      const bodyBuf = Buffer.from(r.bodyBase64 || '', 'base64');
      const headerMap = new Map<string, string>(
        Object.entries(r.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)])
      );
      pending.resolve({
        ok: Boolean(r.ok),
        status: Number(r.status),
        statusText: r.statusText || '',
        headers: {
          get: (name: string) => headerMap.get(String(name).toLowerCase()) ?? null
        },
        text: async () => bodyBuf.toString('utf8'),
        json: async () => JSON.parse(bodyBuf.toString('utf8')),
        arrayBuffer: async () => bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength),
        buffer: async () => bodyBuf
      });
    }
  });
}

function supervisedNetFetch(url: string, options: any = {}, timeoutMs = 20000): Promise<any> {
  ensureIpcFetchListener();
  return new Promise((resolve, reject) => {
    if (typeof process.send !== 'function') {
      reject(new Error('IPC channel unavailable for supervised net.fetch'));
      return;
    }
    const id = crypto.randomBytes(8).toString('hex');
    const timer = setTimeout(() => {
      pendingIpcFetches.delete(id);
      reject(new Error(`ERR_CONNECTION_TIMED_OUT (${timeoutMs}ms)`));
    }, timeoutMs);

    pendingIpcFetches.set(id, { resolve, reject, timer });

    const serializedBody = typeof options.body === 'string'
      ? options.body
      : (Buffer.isBuffer(options.body) ? options.body.toString('utf8') : undefined);

    process.send({
      type: 'net_fetch_request',
      id,
      url,
      options: {
        method: options.method || 'GET',
        headers: options.headers || {},
        body: serializedBody,
        timeoutMs
      }
    });
  });
}

/**
 * Dual-stack, proxy-aware agent fetcher:
 * 1. When supervised by Electron Counter App, proxies all requests through Electron's Chromium
 *    `net.fetch` in the parent process (inheriting Windows system proxy, PAC scripts, proxy auth,
 *    OS Trusted Root CA store, automatic DoH fallback, and RFC 8305 Happy Eyeballs).
 * 2. When invoked standalone CLI, uses Node 20+ built-in `globalThis.fetch` (native dual-stack
 *    Happy Eyeballs without hardcoded IPv4/IP hacks).
 */
let preferDirectFetch = process.env.PRINTBK_FORCE_CHROMIUM_FETCH !== '1';

async function agentFetch(url: string, options: any = {}, retries = 2, timeoutMs = 20000): Promise<any> {
  const canUseChromiumIpc = process.env.DESKTOP_SUPERVISED === 'true' && typeof process.send === 'function';

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (preferDirectFetch || !canUseChromiumIpc) {
        return await globalThis.fetch(url, {
          ...options,
          signal: options.signal || AbortSignal.timeout(timeoutMs)
        });
      }
      return await supervisedNetFetch(url, options, timeoutMs);
    } catch (err: any) {
      // Auto-fallback to Chromium proxy/cert stack on Windows LAN proxies, DoH, or custom root CAs
      if (canUseChromiumIpc && preferDirectFetch) {
        preferDirectFetch = false;
        try {
          return await supervisedNetFetch(url, options, timeoutMs);
        } catch (ipcErr: any) {
          err = ipcErr;
        }
      }
      if (attempt === retries) {
        throw err;
      }
      await new Promise(r => setTimeout(r, 450 * (attempt + 1)));
    }
  }
}
import { loadConfig, saveConfig, AgentConfig } from './config';
import { discoverPrinters } from './printers';
import { executeSumatraPrint } from './sumatra';
import { convertToPdf } from './converter';
import { processDocumentLayout, expandAndMergePdfParts, PrintPart } from './layout';
import { generateTestPrintPdf, generateQrPrintPdf } from './testprint';
import { cleanJobFiles, startSweeper } from './sweeper';
import { executeDryRunPrint } from './dryrun';
import { logger } from './logger';
import { TrayManager } from './tray';

const PLACEHOLDER_PRINTER_NAMES = new Set([
  '',
  'none',
  'null',
  'undefined',
  'unassigned',
  'bw',
  'colour',
  'color',
  'photo',
  'both',
  'default printer',
  'b&w printer',
  'bw printer',
  'colour printer',
  'color printer',
  'photo printer',
  'no b&w printer',
  'no bw printer',
  'no colour printer',
  'no color printer',
  'no photo printer',
]);

export function sanitizePrinterName(name?: string | null): string {
  const clean = String(name || '').trim();
  if (!clean || PLACEHOLDER_PRINTER_NAMES.has(clean.toLowerCase())) return '';
  return clean;
}

export interface PrinterRoutingInput {
  partRole: 'bw' | 'colour' | 'both' | 'photo';
  totalPartPages: number;
  isPhotoOrder: boolean;
  isPassportPhotoOrder: boolean;
  isBwPhotoOrder: boolean;
  forceMainBw?: boolean;
  forceMainColour?: boolean;
  jobPrinter?: string;
  profiles: {
    bw?: string;
    bw_small?: string;
    colour?: string;
    colour_small?: string;
    photo?: string;
    photo_bw?: string;
    passport_photo?: string;
  };
}

/**
 * Deterministically routes a prepared PrintPart to the right physical printer.
 * Part color role ALWAYS wins over any stale job-level printer guess so Colour never
 * lands on B&W and B&W (including B&W Passport/A4 photos, custom range, and Reports)
 * never lands on Colour. When the same order contains >10p pages in a color family,
 * forceMainBw / forceMainColour routes all items of that color family to the main (>10p) printer.
 */
export function resolveTargetPrinterForPart(input: PrinterRoutingInput): string {
  const profileBw = sanitizePrinterName(input.profiles.bw);
  const profileBwSmall = sanitizePrinterName(input.profiles.bw_small);
  const profileColour = sanitizePrinterName(input.profiles.colour);
  const profileColourSmall = sanitizePrinterName(input.profiles.colour_small);
  const profilePhoto = sanitizePrinterName(input.profiles.photo);
  const profilePhotoBw = sanitizePrinterName(input.profiles.photo_bw);
  const profilePassportPhoto = sanitizePrinterName(input.profiles.passport_photo);
  const jobPrinterClean = sanitizePrinterName(input.jobPrinter);

  const isBwPart = input.partRole === 'bw' || input.isBwPhotoOrder;
  const isPhotoPart = !isBwPart && (input.partRole === 'photo' || input.isPhotoOrder);
  const isSmallPart = isBwPart
    ? (!input.forceMainBw && input.totalPartPages <= 10)
    : (!input.forceMainColour && input.totalPartPages <= 10);

  const bwOnlySet = new Set([profileBw, profileBwSmall, profilePhotoBw].filter(Boolean).map(n => n.toLowerCase()));
  const nonBwSet = new Set([profileColour, profileColourSmall, profilePhoto, profilePassportPhoto].filter(Boolean).map(n => n.toLowerCase()));

  if (isPhotoPart) {
    if (input.isPassportPhotoOrder && profilePassportPhoto) {
      return profilePassportPhoto;
    }
    if (profilePhoto) {
      return profilePhoto;
    }
    if (isSmallPart && profileColourSmall) {
      return profileColourSmall;
    }
    if (profileColour) {
      return profileColour;
    }
    if (profileColourSmall) {
      return profileColourSmall;
    }
    if (jobPrinterClean && !bwOnlySet.has(jobPrinterClean.toLowerCase())) {
      return jobPrinterClean;
    }
    return '';
  }

  if (isBwPart) {
    if (input.isPhotoOrder && profilePhotoBw) {
      return profilePhotoBw;
    }
    if (isSmallPart && profileBwSmall) {
      return profileBwSmall;
    }
    if (profileBw) {
      return profileBw;
    }
    if (profileBwSmall) {
      return profileBwSmall;
    }
    if (jobPrinterClean && !nonBwSet.has(jobPrinterClean.toLowerCase())) {
      return jobPrinterClean;
    }
    return '';
  }

  // Colour document / Colour report / Colour custom-range or split part
  if (isSmallPart && profileColourSmall) {
    return profileColourSmall;
  }
  if (profileColour) {
    return profileColour;
  }
  if (profileColourSmall) {
    return profileColourSmall;
  }
  if (jobPrinterClean && !bwOnlySet.has(jobPrinterClean.toLowerCase())) {
    return jobPrinterClean;
  }
  return profilePhoto || '';
}

const PID_FILE_PATH = path.resolve(process.cwd(), 'agent.pid');

function writePid(): void {
  try {
    fs.writeFileSync(PID_FILE_PATH, String(process.pid), 'utf8');
  } catch (_) {}
}

function removePid(): void {
  try {
    if (fs.existsSync(PID_FILE_PATH)) {
      fs.unlinkSync(PID_FILE_PATH);
    }
  } catch (_) {}
}

class PrintAgentDaemon {
  private config: AgentConfig;
  private isRunning = false;
  private heartbeatTimer?: NodeJS.Timeout;
  private sweeperTimer?: NodeJS.Timeout;
  private activeJobTempFiles: string[] = [];
  private mixedColourMode: 'split' | 'colour' = 'split';
  private trayManager?: TrayManager;
  private shopSettings?: any;
  private lastLocalPrinterUpdateAt = 0;
  private wakePollResolver: (() => void) | null = null;
  private wakePollTimer: NodeJS.Timeout | null = null;
  private pendingImmediatePoll = false;
  private lastSentPrinterSig = '';
  private lastHeartbeatSentAt = 0;
  private localPrinterWatchTimer?: NodeJS.Timeout;
  private preparedPartsCache = new Map<string, { parts: PrintPart[]; createdAt: number }>();
  private pendingStatusReports: Array<{ url: string; body: string; createdAt: number }> = [];

  private wakePollLoop(): void {
    this.pendingImmediatePoll = true;
    if (this.wakePollTimer) {
      clearTimeout(this.wakePollTimer);
      this.wakePollTimer = null;
    }
    if (this.wakePollResolver) {
      const resolve = this.wakePollResolver;
      this.wakePollResolver = null;
      resolve();
    }
  }

  constructor(cliArgs?: string[]) {
    this.config = loadConfig(cliArgs);
  }

  private get authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Agent-Token': this.config.agentToken,
      'X-Agent-Device-Token': this.config.agentToken
    };
    if (this.config.agentDeviceId) headers['X-Agent-Device-Id'] = this.config.agentDeviceId;
    if (this.config.counterId) headers['X-Counter-Id'] = this.config.counterId;
    if (this.config.staffDeviceId) headers['X-Staff-Device-Id'] = this.config.staffDeviceId;
    return headers;
  }

  public async start(): Promise<void> {
    writePid();

    logger.info('====================================================');
    logger.info('           PRINTBK REAL-TIME PRINT AGENT             ');
    logger.info('====================================================');
    logger.info(`PID:            ${process.pid}`);
    logger.info(`API Base:       ${this.config.apiBase}`);
    logger.info(`Device Label:   ${this.config.deviceLabel}`);
    logger.info(`Execution Mode: ${this.config.dryRun ? 'DRY-RUN (Simulated)' : 'PRODUCTION (Physical)'}`);
    logger.info(`Work Dir:       ${this.config.workDir}`);
    logger.info(`Logs File:      ${logger.getLogPath()}`);
    if (this.config.dryRun) {
      logger.info(`Dry-Run Dir:    ${this.config.dryRunDir}`);
    }
    logger.info('----------------------------------------------------');

    // Initialize System Tray Companion (standalone CLI only; skipped when supervised by Electron desktop app)
    if (process.env.DESKTOP_SUPERVISED !== 'true') {
      const staffUrl = `${this.config.apiBase.replace(/\/server\/api$/, '')}/staff`;
      this.trayManager = new TrayManager(process.pid, logger.getLogPath(), staffUrl);
      this.trayManager.start();
      this.trayManager.onAction(async (action) => {
        logger.info(`[Agent] System tray action: ${action}`);
        if (action === 'test_print') {
          await this.triggerLocalTestPrint();
        } else if (action === 'check_update') {
          await this.sendHeartbeat();
        } else if (action === 'exit') {
          this.shutdown();
        }
      });
    }

    // Listen for IPC messages from desktop supervisor
    if (process.on) {
      process.on('message', async (msg: any) => {
        if (msg?.type === 'test_print') {
          logger.info(`[Agent] IPC test_print requested for role: ${msg.role || 'bw'}, printer: ${msg.specificPrinter || 'auto'}`);
          await this.triggerLocalTestPrint(msg.specificPrinter || msg.role);
        } else if (msg?.type === 'update_printers' && msg?.printerProfiles) {
          const pp = msg.printerProfiles;
          this.lastLocalPrinterUpdateAt = Date.now();
          if (pp.bw !== undefined) this.config.printerProfiles.bw = sanitizePrinterName(pp.bw);
          if (pp.bw_small !== undefined) this.config.printerProfiles.bw_small = sanitizePrinterName(pp.bw_small);
          if (pp.colour !== undefined) this.config.printerProfiles.colour = sanitizePrinterName(pp.colour);
          if (pp.colour_small !== undefined) this.config.printerProfiles.colour_small = sanitizePrinterName(pp.colour_small);
          if (pp.photo !== undefined) this.config.printerProfiles.photo = sanitizePrinterName(pp.photo);
          if (pp.photo_bw !== undefined) this.config.printerProfiles.photo_bw = sanitizePrinterName(pp.photo_bw);
          if (pp.passport_photo !== undefined) this.config.printerProfiles.passport_photo = sanitizePrinterName(pp.passport_photo);
          if (msg.ipPrinters && typeof msg.ipPrinters === 'object') {
            this.config.ipPrinters = { ...(this.config.ipPrinters || {}), ...msg.ipPrinters };
          }
          saveConfig({
            printerProfiles: this.config.printerProfiles,
            ...(this.config.ipPrinters ? { ipPrinters: this.config.ipPrinters } : {})
          });
          logger.info(`[Agent] IPC printerProfiles updated: bw="${this.config.printerProfiles.bw}", bw_small="${this.config.printerProfiles.bw_small}", colour="${this.config.printerProfiles.colour}", colour_small="${this.config.printerProfiles.colour_small}", photo="${this.config.printerProfiles.photo}", photo_bw="${this.config.printerProfiles.photo_bw}", passport_photo="${this.config.printerProfiles.passport_photo}"`);
          await discoverPrinters(this.config.dryRun, this.config.printerProfiles, true).catch(() => []);
          await this.sendHeartbeat().catch(() => {});
        } else if (msg?.type === 'poll_now') {
          this.wakePollLoop();
        } else if (msg?.type === 'shutdown') {
          this.shutdown();
        }
      });
    }

    // 1. Pair if no token exists
    if (!this.config.agentToken) {
      if (this.trayManager) {
        this.trayManager.notify('PrintBK Agent Setup Required', 'Agent not yet paired. Click to configure counter.');
      }
      await this.pairDevice();
    }

    this.isRunning = true;

    // 2. Start Background Sweeper for orphan files
    this.sweeperTimer = startSweeper(this.config.workDir);

    // 3. Initial Heartbeat & Spooler sync
    await this.sendHeartbeat();

    // 4. Local zero-cloud printer change watcher + smart keepalive heartbeat (120s open / 600s closed)
    this.localPrinterWatchTimer = setInterval(async () => {
      if (!this.isRunning) return;
      try {
        const localPrinters = await discoverPrinters(this.config.dryRun, this.config.printerProfiles);
        if (process.send) {
          process.send({ type: 'printers', printers: localPrinters });
        }
        const sig = localPrinters.map(p => `${p.name}|${p.role}|${p.online}|${p.status}`).sort().join(';');
        const isClosed = this.shopSettings?.open === false;
        const maxIntervalMs = isClosed ? 600000 : Math.max(60000, this.config.heartbeatIntervalMs || 120000);
        if (sig !== this.lastSentPrinterSig || (Date.now() - this.lastHeartbeatSentAt >= maxIntervalMs)) {
          await this.sendHeartbeat();
        }
      } catch (_) {}
    }, 20000);

    // 5. Start Adaptive Event-Driven Job Polling Loop
    this.pollLoop();

    // Setup graceful exit
    process.on('SIGINT', () => this.shutdown());
    process.on('SIGTERM', () => this.shutdown());
  }

  private lastPairAttempt = 0;

  private async pairDevice(): Promise<void> {
    // 1. Never re-pair automatically if supervised by Desktop counter app
    if (process.env.DESKTOP_SUPERVISED === 'true' || process.env.ELECTRON_RUN_AS_NODE === '1') {
      logger.warn('[Agent] 401 received: Desktop supervisor manages workstation pairing; skipping standalone re-pair.');
      return;
    }

    // 2. Strict rate limit: never re-pair more than once per 5 minutes
    const now = Date.now();
    if (now - this.lastPairAttempt < 5 * 60 * 1000) {
      logger.warn('[Agent] Skipping pairDevice: throttled to prevent runaway device creation.');
      return;
    }
    this.lastPairAttempt = now;

    logger.info(`[Agent] Pairing device with setup code against ${this.config.apiBase}...`);
    try {
      const res = await agentFetch(`${this.config.apiBase}/server/api/agent/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setupCode: this.config.agentSetupCode,
          label: this.config.deviceLabel
        })
      });

      if (!res.ok) {
        const err = await res.text();
        throw new Error(`Pairing failed with status ${res.status}: ${err}`);
      }

      const data: any = await res.json();
      if (!data.token) throw new Error('No token returned in pairing response');

      this.config.agentToken = data.token;
      saveConfig({ agentToken: data.token, paired: true });
      logger.info(`[Agent] Device successfully paired! Token secured with DPAPI.`);
      this.trayManager?.notify('PrintBK Agent Paired', 'Counter PC successfully paired and ready.');
    } catch (err: any) {
      logger.error(`[Agent] CRITICAL: Device pairing failed: ${err.message}`);
    }
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const printers = await discoverPrinters(this.config.dryRun, this.config.printerProfiles);
      this.lastSentPrinterSig = printers.map(p => `${p.name}|${p.role}|${p.online}|${p.status}`).sort().join(';');
      this.lastHeartbeatSentAt = Date.now();
      if (process.send) {
        process.send({ type: 'status', status: 'connected' });
        process.send({ type: 'printers', printers });
      }
      const res = await agentFetch(`${this.config.apiBase}/server/api/agent/heartbeat`, {
        method: 'POST',
        headers: this.authHeaders,
        body: JSON.stringify({
          label: this.config.deviceLabel,
          deviceId: this.config.agentDeviceId || undefined,
          counterId: this.config.counterId || undefined,
          staffDeviceId: this.config.staffDeviceId || undefined,
          printers
        })
      });

      if (res.status === 401) {
        logger.warn('[Agent] 401 Unauthorized during heartbeat: attempting re-pair...');
        await this.pairDevice();
        return;
      }

      if (res.ok) {
        if (process.send) {
          process.send({ type: 'status', status: 'connected' });
        }
        logger.info(`[Heartbeat] OK - agent connected to ${this.config.apiBase} (${printers.length} printers online)`);
        const body: any = await res.json();
        if (body.shop_settings) {
          this.shopSettings = body.shop_settings;
          if (body.shop_settings.mixed_colour_mode) {
            this.mixedColourMode = body.shop_settings.mixed_colour_mode;
          }
          // When running supervised inside Desktop Counter App, ONLY sync this PC's own device_printer_mapping
          // so changes on another connected PC never overwrite this PC's local printer settings.
          const scopedPm = body.shop_settings.device_printer_mapping
            || (process.env.DESKTOP_SUPERVISED === 'true' ? null : body.shop_settings.printer_mapping);
          if (scopedPm && (Date.now() - this.lastLocalPrinterUpdateAt > 8000)) {
            const pm = scopedPm;
            const nextBw = sanitizePrinterName(pm.bw);
            const nextBwSmall = sanitizePrinterName(pm.bw_small);
            const nextColour = sanitizePrinterName(pm.colour);
            const nextColourSmall = sanitizePrinterName(pm.colour_small);
            const nextPhoto = sanitizePrinterName(pm.photo);
            const nextPhotoBw = sanitizePrinterName(pm.photo_bw);
            const nextPassportPhoto = sanitizePrinterName(pm.passport_photo);
            let changed = false;
            if (nextBw && this.config.printerProfiles.bw !== nextBw) {
              this.config.printerProfiles.bw = nextBw;
              changed = true;
            }
            if (pm.bw_small !== undefined && this.config.printerProfiles.bw_small !== nextBwSmall) {
              this.config.printerProfiles.bw_small = nextBwSmall;
              changed = true;
            }
            if (nextColour && this.config.printerProfiles.colour !== nextColour) {
              this.config.printerProfiles.colour = nextColour;
              changed = true;
            }
            if (pm.colour_small !== undefined && this.config.printerProfiles.colour_small !== nextColourSmall) {
              this.config.printerProfiles.colour_small = nextColourSmall;
              changed = true;
            }
            if (nextPhoto && this.config.printerProfiles.photo !== nextPhoto) {
              this.config.printerProfiles.photo = nextPhoto;
              changed = true;
            }
            if (pm.photo_bw !== undefined && this.config.printerProfiles.photo_bw !== nextPhotoBw) {
              this.config.printerProfiles.photo_bw = nextPhotoBw;
              changed = true;
            }
            if (pm.passport_photo !== undefined && this.config.printerProfiles.passport_photo !== nextPassportPhoto) {
              this.config.printerProfiles.passport_photo = nextPassportPhoto;
              changed = true;
            }
            if (changed) {
              saveConfig({ printerProfiles: this.config.printerProfiles });
              logger.info(`[Agent] Synced printerProfiles from server: bw="${this.config.printerProfiles.bw}", bw_small="${this.config.printerProfiles.bw_small}", colour="${this.config.printerProfiles.colour}", colour_small="${this.config.printerProfiles.colour_small}", photo="${this.config.printerProfiles.photo}", photo_bw="${this.config.printerProfiles.photo_bw}", passport_photo="${this.config.printerProfiles.passport_photo}"`);
              discoverPrinters(this.config.dryRun, this.config.printerProfiles, true).catch(() => {});
            }
          }
        }
        this.trayManager?.updateStatus(`PrintBK Agent (Online - ${printers.length} printer${printers.length > 1 ? 's' : ''})`);
      } else {
        this.trayManager?.updateStatus('PrintBK Agent (Connecting...)');
      }
    } catch (err: any) {
      logger.warn(`[Agent] Heartbeat communication failed: ${err.message}`);
      this.trayManager?.updateStatus('PrintBK Agent (Connecting...)');
    }
  }

  private async pollLoop(): Promise<void> {
    let emptyCycles = 0;
    while (this.isRunning) {
      this.pendingImmediatePoll = false;
      let waitMs = Math.max(10000, this.config.pollIntervalMs || 30000);
      try {
        await this.flushPendingStatusReports();
        const hasJob = await this.pollNextJob();
        if (hasJob) {
          emptyCycles = 0;
          waitMs = 150; // Burst immediately until active print queue drains cleanly
        } else {
          emptyCycles++;
          if (this.shopSettings?.open === false) {
            waitMs = 120000; // Shop closed: check at most every 2m
          } else {
            // Active shop idle: 300ms right after activity, 600ms steady-state (Counter IPC wakes in <5ms)
            waitMs = emptyCycles <= 4 ? 300 : 600;
          }
        }
      } catch (err: any) {
        console.warn(`[Agent] Polling cycle error: ${err.message}`);
        waitMs = 20000;
      }

      if (process.argv.includes('--once')) {
        break;
      }

      if (this.pendingImmediatePoll) {
        continue;
      }

      await new Promise<void>(resolve => {
        this.wakePollResolver = resolve;
        this.wakePollTimer = setTimeout(() => {
          this.wakePollTimer = null;
          this.wakePollResolver = null;
          resolve();
        }, waitMs);
      });
    }
  }

  private async pollNextJob(): Promise<boolean> {
    const res = await agentFetch(`${this.config.apiBase}/server/api/agent/jobs/next`, {
      method: 'GET',
      headers: this.authHeaders
    });

    if (res.status === 204) {
      return false; // Queue empty
    }

    if (!res.ok) {
      if (res.status === 401) {
        await this.pairDevice();
      }
      return false;
    }

    const payload: any = await res.json();
    if (!payload || !payload.type) return false;

    console.log(`[Agent] Acquired job type: ${payload.type}`);

    if (payload.type === 'test_print') {
      await this.handleTestPrintJob(payload);
      return true;
    }

    if (payload.type === 'print_qr') {
      await this.handlePrintQrJob(payload);
      return true;
    }

    if (payload.type === 'prepare') {
      await this.handleEarlyPrepareJob(payload);
      return true;
    }

    if (payload.type === 'print') {
      await this.handlePrintJob(payload);
      return true;
    }

    return false;
  }

  /* ─── Handlers ─────────────────────────────────────────────────── */

  private resolveIpTarget(printerName: string): { ip: string; port: number; protocol: 'raw' | 'lpr' } | null {
    const clean = (printerName || '').trim();
    if (!clean) return null;
    if (this.config.ipPrinters && this.config.ipPrinters[clean]) {
      return this.config.ipPrinters[clean];
    }
    const parenMatch = clean.match(/\((\d{1,3}(?:\.\d{1,3}){3}):(\d+)\)/);
    if (parenMatch) {
      return { ip: parenMatch[1], port: Number(parenMatch[2]) || 9100, protocol: 'raw' };
    }
    const bareMatch = clean.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?$/);
    if (bareMatch) {
      return { ip: bareMatch[1], port: Number(bareMatch[2]) || 9100, protocol: 'raw' };
    }
    return null;
  }

  private async handleTestPrintJob(payload: any): Promise<void> {
    const { job, targetPrinter } = payload;
    const discovered = await discoverPrinters(this.config.dryRun, this.config.printerProfiles, false).catch(() => []);
    const itemIdRole = (job?.item_id || '').replace(/^test-print-/, '');
    const detectedRole = (
      itemIdRole === 'colour' ||
      itemIdRole === 'colour_small' ||
      itemIdRole === 'photo' ||
      itemIdRole === 'photo_bw' ||
      itemIdRole === 'passport_photo' ||
      itemIdRole === 'bw' ||
      itemIdRole === 'bw_small'
    ) ? itemIdRole : '';
    let printerName = sanitizePrinterName(targetPrinter);
    const ipMatch = this.resolveIpTarget(printerName);
    if (!ipMatch) {
      if (!printerName || printerName === 'bw' || detectedRole === 'bw') {
        printerName = this.config.printerProfiles.bw || discovered.find(p => p.role === 'bw' || p.role === 'both')?.name || '';
      } else if (printerName === 'bw_small' || detectedRole === 'bw_small') {
        printerName = this.config.printerProfiles.bw_small || this.config.printerProfiles.bw || discovered.find(p => p.role === 'bw' || p.role === 'both')?.name || '';
      } else if (printerName === 'photo_bw' || detectedRole === 'photo_bw') {
        printerName = this.config.printerProfiles.photo_bw || this.config.printerProfiles.bw_small || this.config.printerProfiles.bw || discovered.find(p => p.role === 'bw' || p.role === 'both')?.name || '';
      } else if (printerName === 'colour' || detectedRole === 'colour') {
        printerName = this.config.printerProfiles.colour || discovered.find(p => p.role === 'colour' || p.role === 'both')?.name || '';
      } else if (printerName === 'colour_small' || detectedRole === 'colour_small') {
        printerName = this.config.printerProfiles.colour_small || this.config.printerProfiles.colour || discovered.find(p => p.role === 'colour' || p.role === 'both')?.name || '';
      } else if (printerName === 'photo' || detectedRole === 'photo') {
        printerName = this.config.printerProfiles.photo || this.config.printerProfiles.colour || discovered.find(p => p.role === 'photo' || p.role === 'colour')?.name || '';
      } else if (printerName === 'passport_photo' || detectedRole === 'passport_photo') {
        printerName = this.config.printerProfiles.passport_photo || this.config.printerProfiles.photo || this.config.printerProfiles.colour || discovered.find(p => p.role === 'photo' || p.role === 'colour')?.name || '';
      }
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test((printerName || '').trim());
      if (isUuid || !printerName) {
        if (detectedRole === 'colour' || targetPrinter === 'colour') {
          printerName = this.config.printerProfiles.colour || discovered.find(p => p.role === 'colour' || p.role === 'both')?.name || '';
        } else if (detectedRole === 'colour_small' || targetPrinter === 'colour_small') {
          printerName = this.config.printerProfiles.colour_small || this.config.printerProfiles.colour || discovered.find(p => p.role === 'colour' || p.role === 'both')?.name || '';
        } else if (detectedRole === 'passport_photo' || targetPrinter === 'passport_photo') {
          printerName = this.config.printerProfiles.passport_photo || this.config.printerProfiles.photo || discovered.find(p => p.role === 'photo' || p.role === 'colour')?.name || '';
        } else if (detectedRole === 'photo' || targetPrinter === 'photo') {
          printerName = this.config.printerProfiles.photo || discovered.find(p => p.role === 'photo' || p.role === 'colour')?.name || '';
        } else if (detectedRole === 'photo_bw' || targetPrinter === 'photo_bw') {
          printerName = this.config.printerProfiles.photo_bw || this.config.printerProfiles.bw_small || this.config.printerProfiles.bw || discovered.find(p => p.role === 'bw' || p.role === 'both')?.name || '';
        } else if (detectedRole === 'bw_small' || targetPrinter === 'bw_small') {
          printerName = this.config.printerProfiles.bw_small || this.config.printerProfiles.bw || discovered.find(p => p.role === 'bw' || p.role === 'both')?.name || '';
        } else {
          printerName = this.config.printerProfiles.bw || discovered.find(p => p.role === 'bw' || p.role === 'both')?.name || '';
        }
        if (!printerName) {
          printerName = discovered.find(p => p.isDefault)?.name || discovered[0]?.name || '';
        }
      }
    }
    console.log(`[Agent] Generating test print for ${printerName || 'Default Printer'}...`);

    try {
      const pdfBytes = await generateTestPrintPdf(printerName || 'Default Printer', { name: 'HKBK Student Point' });
      const part: PrintPart = {
        role: 'both',
        pdfBytes,
        pageCount: 1,
        pagesList: [1]
      };

      if (this.config.dryRun) {
        await executeDryRunPrint(job.id, printerName, { kind: 'test_print' }, [part], this.config.dryRunDir, async (p, t) => {
          await this.reportProgress(job.id, p, t);
        });
      } else {
        const tempPdf = path.join(this.config.workDir, `test_print_${job.id}.pdf`);
        fs.writeFileSync(tempPdf, pdfBytes);
        this.activeJobTempFiles.push(tempPdf);

        await this.reportProgress(job.id, 1, 1);
        await executeSumatraPrint(
          tempPdf,
          printerName,
          { copies: 1, paper: 'A4', docTitle: 'PrintBK Test Page' },
          this.config.sumatraPath,
          this.resolveIpTarget(printerName)
        );
        cleanJobFiles([tempPdf]);
      }

      await this.reportComplete(job.id, 1);
      console.log(`[Agent] Test print completed successfully.`);
    } catch (err: any) {
      console.error(`[Agent] Test print failed: ${err.message}`);
      await this.reportFailure(job.id, 'PRINTER_ERROR', err.message);
    }
  }

  private async handlePrintQrJob(payload: any): Promise<void> {
    const { job, targetPrinter } = payload;
    const discovered = await discoverPrinters(this.config.dryRun, this.config.printerProfiles).catch(() => []);
    let printerName = targetPrinter || this.config.printerProfiles.colour;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test((printerName || '').trim());
    if (isUuid || !printerName || printerName === 'bw' || printerName === 'colour' || printerName === 'photo' || !discovered.some(p => p.name.toLowerCase() === (printerName || '').toLowerCase())) {
      printerName = discovered.find(p => p.name.toLowerCase() === (this.config.printerProfiles.colour || '').toLowerCase())?.name
        || discovered.find(p => p.role === 'colour' || p.role === 'both')?.name
        || discovered.find(p => p.isDefault)?.name
        || discovered[0]?.name
        || '';
    }
    const qrUrl = `${this.config.apiBase.replace('/server/api', '')}/app/index.html?v=1.0.7`;

    console.log(`[Agent] Generating Print Your QR sign for ${printerName || 'Default Printer'}...`);

    try {
      const pdfBytes = await generateQrPrintPdf(qrUrl, this.shopSettings || { name: 'HKBK Student Point' });
      const part: PrintPart = {
        role: 'colour',
        pdfBytes,
        pageCount: 1,
        pagesList: [1]
      };

      if (this.config.dryRun) {
        await executeDryRunPrint(job.id, printerName, { kind: 'print_qr' }, [part], this.config.dryRunDir, async (p, t) => {
          await this.reportProgress(job.id, p, t);
        });
      } else {
        const tempPdf = path.join(this.config.workDir, `qr_sign_${job.id}.pdf`);
        fs.writeFileSync(tempPdf, pdfBytes);
        this.activeJobTempFiles.push(tempPdf);

        await this.reportProgress(job.id, 1, 1);
        await executeSumatraPrint(tempPdf, printerName, { copies: 1, paper: 'A4', docTitle: 'PrintBK QR Poster' }, this.config.sumatraPath);
        cleanJobFiles([tempPdf]);
      }

      await this.reportComplete(job.id, 1);
      console.log(`[Agent] Print QR completed successfully.`);
    } catch (err: any) {
      console.error(`[Agent] Print QR failed: ${err.message}`);
      await this.reportFailure(job.id, 'PRINTER_ERROR', err.message);
    }
  }

  private async prepareItemParts(item: any, tempJobFiles: string[] = []): Promise<PrintPart[]> {
    const downloadedFiles = await this.downloadItemFiles(item);
    tempJobFiles.push(...downloadedFiles);

    if (downloadedFiles.length === 0) {
      throw new Error('No document files available for print job');
    }

    const baseSettings = item.payload?.settings || item.payload || {};
    const fileSpecs = Array.isArray(item.payload?.files) ? item.payload.files : null;
    const allParts: PrintPart[] = [];

    for (let fileIdx = 0; fileIdx < downloadedFiles.length; fileIdx++) {
      const filePath = downloadedFiles[fileIdx];
      let pdfPath = filePath;
      const ext = path.extname(filePath).toLowerCase();
      if (ext !== '.pdf') {
        pdfPath = await convertToPdf(filePath, this.config.workDir, this.config.libreOfficePath);
        tempJobFiles.push(pdfPath);
      }

      const fileSpec = fileSpecs && fileSpecs[fileIdx] ? fileSpecs[fileIdx] : null;
      const specSettings = fileSpec?.settings ? { ...fileSpec, ...fileSpec.settings } : (fileSpec || {});
      const hasPerFileSpecs = Boolean(fileSpecs && fileSpecs.length > 0 && fileSpec);
      const effectiveSided = specSettings?.sides || specSettings?.sided || baseSettings.sides || baseSettings.sided || 'single';
      const resolvedKind = specSettings?.kind || (item.kind === 'report' ? (specSettings.colorMode === 'bw' ? 'document_bw' : specSettings.colorMode === 'colour' || specSettings.colorMode === 'color' ? 'document_colour' : 'report') : item.kind) || baseSettings.kind;
      const fileOptions = {
        ...baseSettings,
        ...specSettings,
        // Never leak aggregate parent Report/Batch totals or mixed colorMode='custom' onto individual files
        colorMode: hasPerFileSpecs
          ? (specSettings?.colorMode ?? specSettings?.colourMode ?? specSettings?.colorPlan?.mode ?? 'bw')
          : (specSettings?.colorMode ?? specSettings?.colourMode ?? baseSettings.colorMode ?? baseSettings.colourMode),
        colorPlan: hasPerFileSpecs ? specSettings?.colorPlan : (specSettings?.colorPlan ?? baseSettings.colorPlan),
        colourPagesCount: hasPerFileSpecs ? Number(specSettings?.colourPagesCount ?? 0) : (specSettings?.colourPagesCount ?? baseSettings.colourPagesCount),
        bwPagesCount: hasPerFileSpecs ? Number(specSettings?.bwPagesCount ?? 0) : (specSettings?.bwPagesCount ?? baseSettings.bwPagesCount),
        range: hasPerFileSpecs ? (specSettings?.range ?? 'all') : (specSettings?.range ?? baseSettings.range),
        copies: Number(specSettings?.copies ?? baseSettings.copies ?? 1),
        sided: effectiveSided,
        sides: effectiveSided,
        kind: resolvedKind,
        photoLayout: specSettings?.photoLayout || baseSettings.photoLayout || (item.payload as any)?.photoLayout,
        photoSize: specSettings?.photoSize || baseSettings.photoSize || (item.payload as any)?.photoSize,
        paper: specSettings?.paper || baseSettings.paper || (item.payload as any)?.paper,
        separatorPages: specSettings?.separatorPages || baseSettings.separatorPages,
        mergedSegments: specSettings?.mergedSegments || baseSettings.mergedSegments || (item.payload as any)?.mergedSegments,
      };

      const buffer = fs.readFileSync(pdfPath);
      const processed = await processDocumentLayout(buffer, fileOptions, this.mixedColourMode, {
        orderNumber: item.order_number,
        pickupCode: item.pickup_code
      });

      allParts.push(...processed.parts);
    }

    return expandAndMergePdfParts(allParts, 300, {
      insertSeparatorBetweenParts: false
    });
  }

  private prunePreparedCache(): void {
    const now = Date.now();
    for (const [k, v] of this.preparedPartsCache.entries()) {
      if (now - v.createdAt > 15 * 60 * 1000) this.preparedPartsCache.delete(k);
    }
    while (this.preparedPartsCache.size > 16) {
      const oldestKey = this.preparedPartsCache.keys().next().value;
      if (!oldestKey) break;
      this.preparedPartsCache.delete(oldestKey);
    }
  }

  private async handleEarlyPrepareJob(payload: any): Promise<void> {
    const { item } = payload;
    console.log(`[Agent] Pre-preparing item #${item.id} (${item.kind}) for order #${item.order_number}...`);

    try {
      const finalParts = await this.prepareItemParts(item, this.activeJobTempFiles);
      if (finalParts.length > 0) {
        this.prunePreparedCache();
        this.preparedPartsCache.set(String(item.id), { parts: finalParts, createdAt: Date.now() });
      }

      // Notify server item is ready_to_print
      await agentFetch(`${this.config.apiBase}/server/api/agent/items/${item.id}/ready`, {
        method: 'POST',
        headers: this.authHeaders
      });

      console.log(`[Agent] Item #${item.id} cached & ready_to_print (0ms approve->print).`);
    } catch (err: any) {
      console.warn(`[Agent] Pre-prepare failed for #${item.id}: ${err.message}`);
    }
  }

  private async handlePrintJob(payload: any): Promise<void> {
    const { job, item } = payload;
    console.log(`[Agent] Executing print job #${job.id} for item #${item.id} (Order #${item.order_number})...`);

    const tempJobFiles: string[] = [];

    try {
      const discoveredPrintersPromise = this.config.dryRun
        ? Promise.resolve([])
        : discoverPrinters(this.config.dryRun, this.config.printerProfiles, false).catch(() => []);
      const baseSettings = item.payload?.settings || item.payload || {};
      const fileSpecs = Array.isArray(item.payload?.files) ? item.payload.files : null;
      const cached = this.preparedPartsCache.get(String(item.id));
      let finalParts: PrintPart[];
      if (cached && cached.parts.length > 0) {
        finalParts = cached.parts;
        this.preparedPartsCache.delete(String(item.id));
        console.log(`[Agent] Fast-path cache hit for item #${item.id} (${finalParts.length} part(s)) — skipping re-download/layout.`);
      } else {
        finalParts = await this.prepareItemParts(item, tempJobFiles);
      }
      const totalPages = finalParts.reduce((acc, p) => acc + p.pageCount, 0);

      if (this.config.dryRun) {
        await executeDryRunPrint(
          job.id,
          sanitizePrinterName(job.printer) || sanitizePrinterName(this.config.printerProfiles.bw) || 'DryRunPrinter',
          item,
          finalParts,
          this.config.dryRunDir,
          async (done, total) => {
            await this.reportProgress(job.id, done, total);
          }
        );
      } else {
        // Physical Print via PrintBKSpooler / SumatraPDF (parallel across distinct printers, strictly sequential within same printer queue)
        let pagesDoneAcc = 0;
        let partIdx = 0;
        const discoveredPrinters = await discoveredPrintersPromise;
        const mapping = this.shopSettings?.device_printer_mapping || (process.env.DESKTOP_SUPERVISED === 'true' ? {} : (this.shopSettings?.printer_mapping || {}));
        type PreparedSpool = {
          partIdx: number;
          part: PrintPart;
          targetPrinter: string;
          partFile: string;
          duplexMode: 'simplex' | 'duplexlong' | 'duplexshort';
          effectivePaper: string;
          remainingCopies: number;
          resolvedIpTarget: { ip: string; port: number; protocol: 'raw' | 'lpr' } | null;
        };
        const queueGroups = new Map<string, PreparedSpool[]>();

        const explicitPhotoPaper = String(baseSettings.paper || (item.payload as any)?.paper || (item.payload as any)?.size || '').toLowerCase();
        const perFileColorModes = Array.isArray(fileSpecs)
          ? fileSpecs.map((f: any) => String(f?.settings?.colorMode || f?.colorMode || f?.colourMode || '').toLowerCase()).filter(Boolean)
          : [];
        const itemColorMode = String(
          baseSettings.colorMode ||
          baseSettings.colourMode ||
          (item.payload as any)?.colorMode ||
          baseSettings.colorPlan?.mode ||
          (perFileColorModes.length === 1 ? perFileColorModes[0] : '') ||
          ''
        ).toLowerCase();
        const isPhotoItem = item.kind === 'photo' || item.kind.includes('photo');
        const isBwPhotoOrder = isPhotoItem && (
          itemColorMode === 'bw' ||
          itemColorMode.includes('b&w') ||
          itemColorMode.includes('mono') ||
          itemColorMode.includes('gray') ||
          (Number((item.payload as any)?.bwPagesCount || 0) > 0 && Number((item.payload as any)?.colourPagesCount || 0) === 0) ||
          (perFileColorModes.length > 0 && perFileColorModes.every(cm => cm === 'bw' || cm.includes('b&w') || cm.includes('mono') || cm.includes('gray')))
        );
        const isExplicitA4Photo =
          explicitPhotoPaper === 'a4' &&
          String((item.payload as any)?.size || '').toLowerCase() !== 'passport' &&
          String(baseSettings.photoSize || '').toLowerCase() !== 'passport';
        const isPassportPhotoOrder =
          isPhotoItem && !isBwPhotoOrder && !isExplicitA4Photo
            ? (
                String((item.payload as any)?.size || '').toLowerCase() === 'passport' ||
                String(baseSettings.photoSize || '').toLowerCase() === 'passport' ||
                String(baseSettings.photoLayout || baseSettings.layout || '').toLowerCase().includes('passport') ||
                (Array.isArray(fileSpecs) && fileSpecs.some((f: any) =>
                  String(f?.settings?.paper || f?.paper || '').toLowerCase() !== 'a4' &&
                  String(f?.photoLayout || f?.settings?.photoLayout || f?.settings?.photoSize || f?.cropMeta?.layout || '').toLowerCase().includes('passport')
                ))
              )
            : false;

        const scopedProfiles = {
          bw: this.config.printerProfiles.bw || mapping.bw,
          bw_small: this.config.printerProfiles.bw_small !== undefined && process.env.DESKTOP_SUPERVISED === 'true' ? this.config.printerProfiles.bw_small : (this.config.printerProfiles.bw_small || mapping.bw_small),
          colour: this.config.printerProfiles.colour || mapping.colour,
          colour_small: this.config.printerProfiles.colour_small !== undefined && process.env.DESKTOP_SUPERVISED === 'true' ? this.config.printerProfiles.colour_small : (this.config.printerProfiles.colour_small || mapping.colour_small),
          photo: this.config.printerProfiles.photo || mapping.photo,
          photo_bw: this.config.printerProfiles.photo_bw !== undefined && process.env.DESKTOP_SUPERVISED === 'true' ? this.config.printerProfiles.photo_bw : (this.config.printerProfiles.photo_bw || mapping.photo_bw),
          passport_photo: this.config.printerProfiles.passport_photo !== undefined && process.env.DESKTOP_SUPERVISED === 'true' ? this.config.printerProfiles.passport_photo : (this.config.printerProfiles.passport_photo || mapping.passport_photo),
        };

        const jobBwTotal = finalParts
          .filter(p => p.role === 'bw' || isBwPhotoOrder)
          .reduce((acc, p) => acc + p.pageCount * Math.max(1, Number(p.copies || 1)), 0);
        const jobColourTotal = finalParts
          .filter(p => !(p.role === 'bw' || isBwPhotoOrder) && !isPhotoItem)
          .reduce((acc, p) => acc + p.pageCount * Math.max(1, Number(p.copies || 1)), 0);
        const forceMainBw = Boolean(job.forceMainBw || jobBwTotal > 10);
        const forceMainColour = Boolean(job.forceMainColour || jobColourTotal > 10);

        for (const part of finalParts) {
          partIdx++;
          const profileBw = sanitizePrinterName(scopedProfiles.bw);
          const profileBwSmall = sanitizePrinterName(scopedProfiles.bw_small);
          const profileColour = sanitizePrinterName(scopedProfiles.colour);
          const profileColourSmall = sanitizePrinterName(scopedProfiles.colour_small);
          const profilePhoto = sanitizePrinterName(scopedProfiles.photo);
          const profilePhotoBw = sanitizePrinterName(scopedProfiles.photo_bw);
          const profilePassportPhoto = sanitizePrinterName(scopedProfiles.passport_photo);

          const isBwPart = part.role === 'bw' || isBwPhotoOrder;
          const totalPartPages = part.pageCount * Math.max(1, Number(part.copies || 1));
          const isSmallBwPart = isBwPart && !forceMainBw && totalPartPages <= 10 && Boolean(profileBwSmall);

          let targetPrinter = resolveTargetPrinterForPart({
            partRole: part.role,
            totalPartPages,
            isPhotoOrder: isPhotoItem,
            isPassportPhotoOrder,
            isBwPhotoOrder,
            forceMainBw,
            forceMainColour,
            jobPrinter: job.printer,
            profiles: scopedProfiles,
          });

          const cleanTarget = sanitizePrinterName(targetPrinter);
          const isTargetUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanTarget);
          const ipTarget = this.resolveIpTarget(cleanTarget);

          let resolvedPrinter = '';
          if (!isTargetUuid && cleanTarget) {
            const exact = discoveredPrinters.find(p => p.name.toLowerCase() === cleanTarget.toLowerCase());
            if (exact) resolvedPrinter = exact.name;
            if (!resolvedPrinter) {
              const fuzzy = discoveredPrinters.find(p => p.name.toLowerCase().includes(cleanTarget.toLowerCase()) || cleanTarget.toLowerCase().includes(p.name.toLowerCase()));
              if (fuzzy) resolvedPrinter = fuzzy.name;
            }
            if (!resolvedPrinter) resolvedPrinter = cleanTarget;
          }

          if (!resolvedPrinter) {
            const profileName = isBwPart
              ? (isBwPhotoOrder && profilePhotoBw ? profilePhotoBw : (isSmallBwPart ? profileBwSmall : (profileBw || profileBwSmall)))
              : (part.role === 'colour'
                ? (!forceMainColour && totalPartPages <= 10 && profileColourSmall ? profileColourSmall : (profileColour || profileColourSmall))
                : (part.role === 'photo'
                  ? (isPassportPhotoOrder && profilePassportPhoto
                    ? profilePassportPhoto
                    : (profilePhoto || (!forceMainColour && totalPartPages <= 10 && profileColourSmall ? profileColourSmall : '') || profileColour || profileColourSmall))
                  : profileBw));
            if (profileName) {
              const profileMatch = discoveredPrinters.find(p => p.name.toLowerCase() === profileName.toLowerCase())
                || discoveredPrinters.find(p => p.name.toLowerCase().includes(profileName.toLowerCase()) || profileName.toLowerCase().includes(p.name.toLowerCase()));
              resolvedPrinter = profileMatch ? profileMatch.name : profileName;
            }
          }

          if (!resolvedPrinter) {
            const bwAssignedSet = new Set([profileBw, profileBwSmall, profilePhotoBw].filter(Boolean).map(n => n.toLowerCase()));
            const colAssignedSet = new Set([profileColour, profileColourSmall, profilePhoto, profilePassportPhoto].filter(Boolean).map(n => n.toLowerCase()));
            const desiredRole = isBwPart ? 'bw' : part.role;
            const compatibleDiscovered = discoveredPrinters.filter(p => {
              const low = p.name.toLowerCase();
              if (isBwPart) {
                if (p.role === 'colour' || p.role === 'photo') return false;
                if (colAssignedSet.has(low) && !bwAssignedSet.has(low)) return false;
                return p.role === 'bw' || p.role === 'both';
              }
              if (p.role === 'bw') return false;
              if (bwAssignedSet.has(low) && !colAssignedSet.has(low)) return false;
              return p.role === 'photo' || p.role === 'colour' || p.role === 'both';
            });
            const roleMatch = compatibleDiscovered.find(p => p.role === desiredRole)
              || (desiredRole === 'photo' ? compatibleDiscovered.find(p => p.role === 'colour') : undefined)
              || compatibleDiscovered.find(p => p.role === 'both')
              || compatibleDiscovered.find(p => p.isDefault)
              || compatibleDiscovered[0];
            if (roleMatch) resolvedPrinter = roleMatch.name;
          }

          if (!resolvedPrinter) {
            const neededLabel = isBwPart ? 'B&W' : (part.role === 'photo' ? 'Photo / Colour' : 'Colour');
            throw new Error(`No ${neededLabel} printer is selected on the Printers page. Please select a ${neededLabel} printer before printing.`);
          }
          targetPrinter = resolvedPrinter;

          const cleanSpoolBase = getCleanSpoolDir(this.config.workDir);
          const spoolSubdir = path.join(cleanSpoolBase, `j_${String(job.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`);
          fs.mkdirSync(spoolSubdir, { recursive: true });
          const cleanDocName = makeCleanOrderFilename(item.order_number, isBwPart ? 'bw' : part.role, partIdx, finalParts.length);
          const partFile = path.join(spoolSubdir, cleanDocName);
          fs.writeFileSync(partFile, part.pdfBytes);
          tempJobFiles.push(partFile);
          tempJobFiles.push(spoolSubdir);

          const duplexMode = part.duplex || (
            (baseSettings.sides === 'double' || baseSettings.sided === 'double')
              ? (baseSettings.duplexEdge === 'short' ? 'duplexshort' : 'duplexlong')
              : 'simplex'
          );

          const requestedPaper = String(
            baseSettings.paper
            || (item.payload as any)?.paper
            || (item.payload as any)?.size
            || (Array.isArray(item.payload?.files) && item.payload.files.find((f: any) => f?.settings?.paper || f?.paper)?.settings?.paper)
            || (Array.isArray(item.payload?.files) && item.payload.files.find((f: any) => f?.paper)?.paper)
            || 'A4'
          );
          const isPhotoOrderOrPart = !isBwPart && (part.role === 'photo' || isPhotoItem || String(baseSettings.kind || '').includes('photo'));
          const effectivePaper = !isBwPart && isPassportPhotoOrder
            ? '4x6'
            : (isPhotoOrderOrPart && requestedPaper.toLowerCase() === '4x6')
              ? '4x6'
              : (requestedPaper.toLowerCase() === 'a3' ? 'A3' : requestedPaper.toLowerCase() === 'legal' ? 'Legal' : 'A4');
          const docTitle = item.order_number
            ? `Order #${item.order_number}${finalParts.length > 1 ? ` (${(isBwPart ? 'bw' : part.role).toUpperCase()})` : ''}`
            : cleanDocName.replace(/\.pdf$/i, '');

          const remainingCopies = Math.max(1, Number(part.copies || 1));
          const resolvedIpTarget = ipTarget || this.resolveIpTarget(targetPrinter);
          const groupKey = targetPrinter.toLowerCase();
          const bucket = queueGroups.get(groupKey) || [];
          const useMonochrome = isBwPart || (part.role !== 'colour' && part.role !== 'photo');
          bucket.push({ partIdx, part, targetPrinter, partFile, duplexMode, effectivePaper, remainingCopies, resolvedIpTarget, docTitle, useMonochrome } as any);
          queueGroups.set(groupKey, bucket);
        }

        await Promise.all(
          Array.from(queueGroups.values()).map(async (group) => {
            for (const sp of group as any[]) {
              logger.info(`[Agent] Spooling part #${sp.partIdx} role=${sp.part.role} printer="${sp.targetPrinter}" pages=${sp.part.pageCount} copies=${sp.remainingCopies} duplex=${sp.duplexMode} color=${sp.useMonochrome ? 'monochrome' : 'color'} docTitle="${sp.docTitle}"${sp.resolvedIpTarget ? ` ip=${sp.resolvedIpTarget.ip}:${sp.resolvedIpTarget.port}` : ''}`);
              await executeSumatraPrint(
                sp.partFile,
                sp.targetPrinter,
                {
                  copies: Math.max(1, sp.remainingCopies),
                  duplex: sp.duplexMode,
                  color: sp.useMonochrome ? 'monochrome' : 'color',
                  paper: sp.effectivePaper,
                  scale: 'fit',
                  docTitle: sp.docTitle
                },
                this.config.sumatraPath,
                sp.resolvedIpTarget
              );
              pagesDoneAcc += sp.part.pageCount;
              void this.reportProgress(job.id, Math.min(totalPages, pagesDoneAcc), totalPages);
            }
          })
        );
      }

      // Report Completion
      await this.reportComplete(job.id, totalPages);
      console.log(`[Agent] Print job #${job.id} completed successfully.`);
    } catch (err: any) {
      console.error(`[Agent] Print job #${job.id} failed: ${err.message}`);
      await this.reportFailure(job.id, 'PRINT_FAILED', err.message);
    } finally {
      // Immediate file cleanup upon completion/failure
      cleanJobFiles(tempJobFiles);
    }
  }

  private async downloadItemFiles(item: any): Promise<string[]> {
    const downloaded: string[] = [];
    let fileRefs: any[] = [];
    if (Array.isArray(item.file_refs)) {
      fileRefs = item.file_refs;
    } else if (typeof item.file_refs === 'string') {
      try {
        const parsed = JSON.parse(item.file_refs);
        if (Array.isArray(parsed)) fileRefs = parsed;
        else if (parsed) fileRefs = [parsed];
      } catch (_) {
        if (item.file_refs) fileRefs = [item.file_refs];
      }
    }

    if (fileRefs.length === 0) {
      if (Array.isArray(item.payload?.files) && item.payload.files.length > 0) {
        for (const f of item.payload.files) {
          if (f.cloudId) fileRefs.push(f.cloudId);
          else if (f.id) fileRefs.push(f.id);
        }
      } else if (item.cloudId) {
        fileRefs.push(item.cloudId);
      } else if (item.payload?.cloudId) {
        fileRefs.push(item.payload.cloudId);
      } else if (item.payload?.fileId) {
        fileRefs.push(item.payload.fileId);
      }
    }

    const results = await Promise.all(
      fileRefs.map(async (ref, fileIdx): Promise<string | null> => {
        const fileId = typeof ref === 'string' ? ref : (ref.id || ref.cloudId);
        if (!fileId) return null;

        // Fast-path cache hit: reuse non-empty file already pre-downloaded by early_prepare
        for (const cachedExt of ['.pdf', '.jpg', '.png', '.docx', '.pptx', '.xlsx', '.doc', '.jpeg', '.webp', '.txt']) {
          const cachedCandidate = path.join(this.config.workDir, `${item.id}_${fileId}${cachedExt}`);
          try {
            if (fs.existsSync(cachedCandidate) && fs.statSync(cachedCandidate).size > 0) {
              return cachedCandidate;
            }
          } catch (_) {}
        }

        const fileUrl = `${this.config.apiBase}/server/api/files/${fileId}`;
        let buffer: Buffer | null = null;
        let lastStatus = 0;
        let contentDispName = '';
        let contentTypeHeader = '';
        for (let attempt = 1; attempt <= 5; attempt++) {
          try {
            const res = await agentFetch(fileUrl, {
              headers: { 'X-Agent-Token': this.config.agentToken }
            }, 0, 60000);
            lastStatus = res.status;
            if (res.ok) {
              const cd = res.headers?.get?.('content-disposition') || '';
              const cdMatch = /filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i.exec(cd);
              if (cdMatch?.[1]) contentDispName = decodeURIComponent(cdMatch[1]);
              contentTypeHeader = String(res.headers?.get?.('content-type') || '').toLowerCase();
              const arrayBuf = typeof (res as any).arrayBuffer === 'function' ? await (res as any).arrayBuffer() : await (res as any).buffer();
              const candidateBuf = Buffer.from(arrayBuf);
              if (candidateBuf && candidateBuf.length > 0) {
                buffer = candidateBuf;
                break;
              }
            }
          } catch (e: any) {
            console.warn(`[Agent] Download attempt ${attempt}/5 for file ${fileId} failed: ${e.message}`);
          }
          await new Promise(r => setTimeout(r, Math.min(350 * attempt, 1500)));
        }

        if (!buffer || buffer.length === 0) {
          console.warn(`[Agent] Failed to download non-empty file ${fileId} after 5 attempts (Last HTTP ${lastStatus})`);
          return null;
        }

        // Detect authentic extension from magic bytes, ZIP entries, per-file spec, or Content-Disposition
        const specFileObj = Array.isArray(item.payload?.files) ? item.payload.files[fileIdx] : null;
        const origName =
          specFileObj?.name ||
          specFileObj?.originalFilename ||
          specFileObj?.fileName ||
          (typeof ref === 'object' ? (ref.name || ref.originalFilename) : '') ||
          contentDispName ||
          item.payload?.originalFilename ||
          item.payload?.fileName ||
          '';
        const extFromName = origName ? path.extname(origName).toLowerCase() : '';

        let detectedExt = '.pdf';
        const magic4 = buffer.slice(0, 4).toString('utf8');
        if (magic4.startsWith('%PDF')) {
          detectedExt = '.pdf';
        } else if (buffer[0] === 0xFF && buffer[1] === 0xD8) {
          detectedExt = '.jpg';
        } else if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
          detectedExt = '.png';
        } else if (buffer.length >= 12 && buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
          detectedExt = '.webp';
        } else if (buffer[0] === 0xD0 && buffer[1] === 0xCF && buffer[2] === 0x11 && buffer[3] === 0xE0) {
          detectedExt = ['.doc', '.xls', '.ppt'].includes(extFromName) ? extFromName : '.doc';
        } else if (buffer[0] === 0x50 && buffer[1] === 0x4B) {
          if (['.docx', '.pptx', '.xlsx'].includes(extFromName)) {
            detectedExt = extFromName;
          } else {
            const zipScan = buffer.slice(0, Math.min(buffer.length, 65536)).toString('latin1');
            if (zipScan.includes('word/')) detectedExt = '.docx';
            else if (zipScan.includes('ppt/')) detectedExt = '.pptx';
            else if (zipScan.includes('xl/')) detectedExt = '.xlsx';
            else detectedExt = extFromName || '.docx';
          }
        } else if (extFromName && extFromName !== '.bin') {
          detectedExt = extFromName;
        } else if (contentTypeHeader.includes('wordprocessingml')) {
          detectedExt = '.docx';
        } else if (contentTypeHeader.includes('presentationml')) {
          detectedExt = '.pptx';
        } else if (contentTypeHeader.includes('spreadsheetml')) {
          detectedExt = '.xlsx';
        } else if (contentTypeHeader.includes('png')) {
          detectedExt = '.png';
        } else if (contentTypeHeader.includes('jpeg') || contentTypeHeader.includes('jpg')) {
          detectedExt = '.jpg';
        } else if (contentTypeHeader.includes('text/plain')) {
          detectedExt = '.txt';
        }

        const outName = `${item.id}_${fileId}${detectedExt}`;
        const outPath = path.join(this.config.workDir, outName);
        fs.writeFileSync(outPath, buffer);
        return outPath;
      })
    );

    if (fileRefs.length > 0 && results.some(r => !r)) {
      throw new Error('One or more files in this order failed to download cleanly');
    }

    for (const r of results) {
      if (r) downloaded.push(r);
    }
    return downloaded;
  }

  private async reportProgress(jobId: string, pagesDone: number, pagesTotal: number): Promise<void> {
    try {
      await agentFetch(`${this.config.apiBase}/server/api/agent/jobs/${jobId}/progress`, {
        method: 'POST',
        headers: this.authHeaders,
        body: JSON.stringify({ pages_done: pagesDone, pages_total: pagesTotal })
      });
    } catch (_) {}
  }

  private async postStatusWithOfflineQueue(url: string, bodyObj: Record<string, any>): Promise<void> {
    const body = JSON.stringify(bodyObj);
    try {
      const res = await agentFetch(url, {
        method: 'POST',
        headers: this.authHeaders,
        body
      }, 2, 15000);
      if (!res || (!res.ok && res.status >= 500)) {
        throw new Error(`HTTP ${res?.status || 'unknown'}`);
      }
    } catch (err: any) {
      console.warn(`[Agent] Status report queued for reconnect retry (${url}): ${err.message}`);
      if (this.pendingStatusReports.length < 50) {
        this.pendingStatusReports.push({ url, body, createdAt: Date.now() });
      }
    }
  }

  private async flushPendingStatusReports(): Promise<void> {
    if (this.pendingStatusReports.length === 0) return;
    const remaining: Array<{ url: string; body: string; createdAt: number }> = [];
    for (const item of this.pendingStatusReports) {
      if (Date.now() - item.createdAt > 30 * 60 * 1000) continue;
      try {
        const res = await agentFetch(item.url, {
          method: 'POST',
          headers: this.authHeaders,
          body: item.body
        }, 1, 10000);
        if (!res || (!res.ok && res.status >= 500)) {
          remaining.push(item);
        }
      } catch (_) {
        remaining.push(item);
      }
    }
    this.pendingStatusReports = remaining;
  }

  private async reportComplete(jobId: string, totalPages: number): Promise<void> {
    await this.postStatusWithOfflineQueue(`${this.config.apiBase}/server/api/agent/jobs/${jobId}/complete`, {
      pages_printed: totalPages
    });
  }

  private async reportFailure(jobId: string, errorCode: string, message: string): Promise<void> {
    await this.postStatusWithOfflineQueue(`${this.config.apiBase}/server/api/agent/jobs/${jobId}/fail`, {
      error_code: errorCode,
      error_message: message
    });
  }

  public async triggerLocalTestPrint(printerNameOrRole?: string): Promise<void> {
    try {
      const printers = await discoverPrinters(this.config.dryRun, this.config.printerProfiles);
      let target = printerNameOrRole;
      if (!target || target === 'bw' || target === 'colour' || target === 'photo' || target === 'both') {
        const role = target || 'bw';
        target = this.config.printerProfiles[role] || printers.find(p => p.role === role)?.name || (printers[0]?.name) || 'Default Printer';
      }
      if (printers.length > 0 && !printers.some(p => p.name.toLowerCase() === (target || '').toLowerCase())) {
        if (target === 'colour' || printerNameOrRole === 'colour') {
          target = this.config.printerProfiles.colour || printers.find(p => p.role === 'colour' || p.role === 'both')?.name;
        } else if (target === 'photo' || printerNameOrRole === 'photo') {
          target = this.config.printerProfiles.photo || this.config.printerProfiles.colour || printers.find(p => p.role === 'photo' || p.role === 'colour')?.name;
        } else {
          target = this.config.printerProfiles.bw || printers.find(p => p.role === 'bw' || p.role === 'both')?.name;
        }
        if (!target) {
          target = printers.find(p => p.isDefault)?.name || printers[0]?.name || 'Default Printer';
        }
      }
      logger.info(`[Agent] Triggering local test print on: ${target}`);
      const pdfBytes = await generateTestPrintPdf(target, { name: 'HKBK Student Point' });
      const part: PrintPart = {
        role: 'both',
        pdfBytes,
        pageCount: 1,
        pagesList: [1]
      };
      if (this.config.dryRun) {
        await executeDryRunPrint('local-test', target, { kind: 'test_print' }, [part], this.config.dryRunDir);
      } else {
        const tempPdf = path.join(this.config.workDir, `local_test_${Date.now()}.pdf`);
        fs.writeFileSync(tempPdf, pdfBytes);
        await executeSumatraPrint(tempPdf, target, { copies: 1, paper: 'A4', docTitle: 'PrintBK Test Page' }, this.config.sumatraPath);
        cleanJobFiles([tempPdf]);
      }
      logger.info(`[Agent] Local test print completed on: ${target}`);
      this.trayManager?.notify('PrintBK Test Print', `Sent test print to ${target}`);
    } catch (err: any) {
      logger.error(`[Agent] Local test print error: ${err.message}`);
    }
  }

  public shutdown(): void {
    logger.info('\n[Agent] Shutting down agent daemon gracefully...');
    this.isRunning = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.localPrinterWatchTimer) clearInterval(this.localPrinterWatchTimer);
    if (this.wakePollTimer) clearTimeout(this.wakePollTimer);
    if (this.sweeperTimer) clearInterval(this.sweeperTimer);
    this.trayManager?.close();
    cleanJobFiles(this.activeJobTempFiles);
    removePid();
    logger.info('[Agent] Cleaned up temporary files and PID. Goodbye.');
    process.exit(0);
  }
}

// Process-level self-healing exception handlers
process.on('uncaughtException', (err) => {
  logger.error('CRITICAL: Uncaught exception in agent process:', err);
  removePid();
  // Exit with non-zero so Task Scheduler triggers auto-restart
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.error('CRITICAL: Unhandled promise rejection in agent process:', reason);
});

process.on('exit', () => {
  removePid();
});

// Start agent if run as main module
let daemonInstance: PrintAgentDaemon | null = null;

if (require.main === module) {
  daemonInstance = new PrintAgentDaemon();
  daemonInstance.start().catch(err => {
    logger.error('[Agent] Fatal error:', err);
    removePid();
    process.exit(1);
  });

  // Graceful IPC/stdin shutdown listener (only when running as agent daemon)
  process.stdin.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg === 'shutdown' || msg === 'exit' || msg.includes('"shutdown"') || msg.includes('"exit"')) {
      if (daemonInstance) {
        daemonInstance.shutdown();
      } else {
        removePid();
        process.exit(0);
      }
    }
  });
}

export { PrintAgentDaemon };
