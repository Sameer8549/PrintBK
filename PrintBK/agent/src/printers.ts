import { exec, execFile } from 'child_process';
import util from 'util';
import os from 'os';

const execAsync = util.promisify(exec);
const execFileAsync = util.promisify(execFile);

export interface DiscoveredPrinter {
  name: string;
  role: 'bw' | 'colour' | 'photo' | 'both';
  online: boolean;
  status: string;
  paper_info: Record<string, boolean>;
  tray_info: Record<string, boolean>;
  isDefault?: boolean;
}

let cachedPrinters: DiscoveredPrinter[] = [];
let lastDiscoverTime = 0;
let lastDiscoverProfileSig = '';

function inferRole(name: string, fallbackProfiles?: Record<string, string>): 'bw' | 'colour' | 'photo' | 'both' {
  const lower = name.toLowerCase();
  if (fallbackProfiles) {
    if (fallbackProfiles.bw && fallbackProfiles.bw.trim().toLowerCase() === lower) return 'bw';
    if (fallbackProfiles.bw_small && fallbackProfiles.bw_small.trim().toLowerCase() === lower) return 'bw';
    if (fallbackProfiles.photo_bw && fallbackProfiles.photo_bw.trim().toLowerCase() === lower) return 'bw';
    if (fallbackProfiles.colour && fallbackProfiles.colour.trim().toLowerCase() === lower) return 'colour';
    if (fallbackProfiles.colour_small && fallbackProfiles.colour_small.trim().toLowerCase() === lower) return 'colour';
    if (fallbackProfiles.photo && fallbackProfiles.photo.trim().toLowerCase() === lower) return 'photo';
    if (fallbackProfiles.passport_photo && fallbackProfiles.passport_photo.trim().toLowerCase() === lower) return 'photo';
  }
  if (lower.includes('photo') || lower.includes('l805') || lower.includes('l1800') || lower.includes('g570') || lower.includes('g670') || lower.includes('pixma')) {
    return 'photo';
  }
  if (lower.includes('color') || lower.includes('colour') || lower.includes('l31') || lower.includes('l32') || lower.includes('l51') || lower.includes('l52') || lower.includes('ecotank') || lower.includes('dcp-t') || lower.includes('mfc-t') || lower.includes('smart tank') || lower.includes('ink tank') || lower.includes('g20') || lower.includes('g30') || lower.includes('g40')) {
    return 'colour';
  }
  if (lower.includes('bw') || lower.includes('b&w') || lower.includes('black') || lower.includes('monochrome') || lower.includes('laserjet') || lower.includes('m1005') || lower.includes('1020') || lower.includes('mono') || lower.includes('hl-') || lower.includes('dcp-l') || lower.includes('dcp-b') || lower.includes('mfc-l') || lower.includes('lbp') || lower.includes('laser') || lower.includes('neverstop') || lower.includes('phaser') || lower.includes('pantum') || lower.includes('ricoh') || lower.includes('samsung') || lower.includes('m20') || lower.includes('m10') || lower.includes('2321') || lower.includes('2900')) {
    return 'bw';
  }
  return 'both';
}

export async function discoverPrinters(dryRun = false, fallbackProfiles?: Record<string, string>, forceRefresh = false): Promise<DiscoveredPrinter[]> {
  const isWindows = os.platform() === 'win32';
  const now = Date.now();
  const profileSig = JSON.stringify({
    bw: fallbackProfiles?.bw || '',
    bw_small: fallbackProfiles?.bw_small || '',
    colour: fallbackProfiles?.colour || '',
    colour_small: fallbackProfiles?.colour_small || '',
    photo: fallbackProfiles?.photo || '',
    photo_bw: fallbackProfiles?.photo_bw || '',
    passport_photo: fallbackProfiles?.passport_photo || ''
  });

  if (!forceRefresh && cachedPrinters.length > 0 && lastDiscoverProfileSig === profileSig && (now - lastDiscoverTime < 300000)) {
    return cachedPrinters;
  }

  if (!dryRun && isWindows) {
    // 1. Live Windows Spooler query (authoritative active printer queues, accurate WorkOffline & PrinterStatus — avoids stale registry keys)
    try {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-InputFormat',
        'None',
        '-Command',
        'Get-CimInstance -ClassName Win32_Printer | Select-Object Name, Default, PrinterStatus, WorkOffline, PortName | ConvertTo-Json -Compress'
      ], { timeout: 10000 });
      if (stdout && stdout.trim()) {
        const parsed = JSON.parse(stdout.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];

        const printers: DiscoveredPrinter[] = list
          .map((item: any) => {
            const name = String(item.Name || '').trim();
            if (!name) return null;
            const isOffline = item.WorkOffline === true;
            const statusVal = Number(item.PrinterStatus || 3);
            const statusText = isOffline ? 'offline' : (statusVal === 3 || statusVal === 4 ? 'ready' : 'busy');
            const lower = name.toLowerCase();
            return {
              name,
              role: inferRole(name, fallbackProfiles),
              online: !isOffline,
              status: statusText,
              paper_info: { A4: true, Legal: true, A3: lower.includes('a3') },
              tray_info: { 'Tray 1': true },
              isDefault: item.Default === true
            } as DiscoveredPrinter;
          })
          .filter((p): p is DiscoveredPrinter => Boolean(p));

        if (printers.length > 0) {
          cachedPrinters = printers;
          lastDiscoverProfileSig = profileSig;
          lastDiscoverTime = Date.now();
          return printers;
        }
      }
    } catch (err: any) {
      console.warn(`[Printers] Win32_Printer query failed (${err.message}), trying registry fallback`);
    }

    // 2. Registry fallback only if Win32_Printer failed
    try {
      const { stdout } = await execAsync('reg query "HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Devices"', { timeout: 4000 });
      let defaultPrinter = '';
      try {
        const defRes = await execAsync('reg query "HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows" /v Device', { timeout: 2000 });
        const match = defRes.stdout.match(/REG_SZ\s+([^,]+)/);
        if (match) defaultPrinter = match[1].trim();
      } catch (_) {}

      const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const printers: DiscoveredPrinter[] = [];

      for (const line of lines) {
        if (!line.includes('REG_SZ')) continue;
        const parts = line.split('REG_SZ');
        const name = parts[0].trim();
        if (!name) continue;
        const lower = name.toLowerCase();
        printers.push({
          name,
          role: inferRole(name, fallbackProfiles),
          online: true,
          status: 'ready',
          paper_info: { A4: true, Legal: true, A3: lower.includes('a3') },
          tray_info: { 'Tray 1': true },
          isDefault: defaultPrinter ? name.toLowerCase() === defaultPrinter.toLowerCase() : (printers.length === 0)
        });
      }

      if (printers.length > 0) {
        cachedPrinters = printers;
        lastDiscoverProfileSig = profileSig;
        lastDiscoverTime = Date.now();
        return printers;
      }
    } catch (_) {}
  }

  // Only use synthetic/profile fallbacks during explicit --dry-run testing; never return placeholder names on real systems
  if (!dryRun) {
    return [];
  }

  const profiles = fallbackProfiles || {};
  const results: DiscoveredPrinter[] = [];
  for (const [role, name] of Object.entries(profiles)) {
    const clean = String(name || '').trim();
    if (!clean) continue;
    const mappedRole: 'bw' | 'colour' | 'photo' | 'both' =
      (role === 'colour' || role === 'colour_small') ? 'colour'
        : (role === 'bw' || role === 'bw_small' || role === 'photo_bw') ? 'bw'
          : (role === 'photo' || role === 'passport_photo') ? 'photo'
            : 'both';
    results.push({
      name: clean,
      role: mappedRole,
      online: true,
      status: 'ready',
      paper_info: { A4: true, Legal: true, A3: role === 'a3' },
      tray_info: { 'Tray 1': true },
      isDefault: role === 'bw'
    });
  }

  // If dry-run and no specific profiles were configured, provide simulated virtual print queues
  if (results.length === 0) {
    return [
      {
        name: 'Simulated B&W Counter Printer',
        role: 'bw',
        online: true,
        status: 'ready',
        paper_info: { A4: true, Legal: true, A3: false },
        tray_info: { 'Tray 1': true },
        isDefault: true
      },
      {
        name: 'Simulated Colour Counter Printer',
        role: 'colour',
        online: true,
        status: 'ready',
        paper_info: { A4: true, Legal: true, A3: true },
        tray_info: { 'Tray 1': true },
        isDefault: false
      }
    ];
  }

  return results;
}
