import fs from 'fs';
import path from 'path';
import net from 'net';
import { execFile } from 'child_process';
import util from 'util';

const execFileAsync = util.promisify(execFile);

export interface PrintSettings {
  copies?: number;
  duplex?: 'simplex' | 'duplexlong' | 'duplexshort';
  color?: 'monochrome' | 'color';
  paper?: 'A4' | 'A3' | 'Legal' | string;
  range?: string;
  tray?: string;
  scale?: 'fit' | 'shrink' | 'noscale';
}

export function buildSumatraSettings(settings: PrintSettings): string {
  const parts: string[] = [];

  if (settings.copies && settings.copies > 1) {
    parts.push(`${settings.copies}x`);
  }

  if (settings.duplex) {
    parts.push(settings.duplex);
  } else {
    parts.push('simplex');
  }

  if (settings.color) {
    parts.push(settings.color);
  }

  if (settings.paper) {
    parts.push(`paper=${settings.paper}`);
  }

  if (settings.range && settings.range !== 'all') {
    parts.push(settings.range);
  }

  if (settings.tray) {
    parts.push(`tray=${settings.tray}`);
  }

  if (settings.scale) {
    parts.push(settings.scale);
  } else {
    parts.push('fit');
  }

  return parts.join(',');
}

export function findSumatraBinary(explicitPath?: string): string | null {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }

  const resourcesDir = (process as any).resourcesPath;
  const execDir = path.dirname(process.execPath || '');
  let moduleDir = '';
  try {
    if (typeof __dirname !== 'undefined') moduleDir = __dirname;
  } catch (_) {}
  if (!moduleDir) {
    try {
      const getMetaUrl = new Function('try { return import.meta.url; } catch (_) { return null; }');
      const metaUrl = getMetaUrl();
      if (metaUrl) {
        moduleDir = path.dirname(new URL(metaUrl).pathname.replace(/^\/([a-zA-Z]:)/, '$1'));
      }
    } catch (_) {}
  }
  if (!moduleDir) moduleDir = process.cwd();

  const candidates = [
    resourcesDir ? path.join(resourcesDir, 'bin', 'SumatraPDF.exe') : '',
    resourcesDir ? path.join(resourcesDir, 'SumatraPDF.exe') : '',
    execDir ? path.join(execDir, 'resources', 'bin', 'SumatraPDF.exe') : '',
    path.resolve(process.cwd(), 'PrintBK/counter-app/bin/SumatraPDF.exe'),
    path.resolve(process.cwd(), 'counter-app/bin/SumatraPDF.exe'),
    path.resolve(moduleDir, '../../counter-app/bin/SumatraPDF.exe'),
    path.resolve(moduleDir, '../../../counter-app/bin/SumatraPDF.exe'),
    path.join(process.cwd(), 'bin', 'SumatraPDF.exe'),
    path.resolve(moduleDir, '../../bin/SumatraPDF.exe'),
    path.resolve(moduleDir, '../../../bin/SumatraPDF.exe'),
    path.resolve(moduleDir, '../bin/SumatraPDF.exe'),
    'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe',
    'C:\\Program Files (x86)\\SumatraPDF\\SumatraPDF.exe',
    path.join(process.env.LOCALAPPDATA || '', 'SumatraPDF', 'SumatraPDF.exe')
  ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return c;
    }
  }

  return null;
}

export async function executeTcpIpRawPrint(
  filePath: string,
  ip: string,
  port: number = 9100
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const payload = fs.readFileSync(filePath);
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host: ip, port }, () => {
      socket.end(payload);
    });
    socket.setTimeout(15000);
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error(`TCP/IP print timed out connecting to ${ip}:${port}`));
    });
    socket.on('error', (err) => {
      reject(new Error(`TCP/IP print failed (${ip}:${port}): ${err.message}`));
    });
    socket.on('close', (hadError) => {
      if (!hadError) resolve();
    });
  });
  return { success: true, stdout: `Sent ${payload.length} bytes over TCP ${ip}:${port}`, stderr: '' };
}

export async function executeSumatraPrint(
  filePath: string,
  printerName: string,
  settings: PrintSettings,
  sumatraBinPath?: string,
  ipTarget?: { ip: string; port: number; protocol?: 'raw' | 'lpr' } | null
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const bin = findSumatraBinary(sumatraBinPath);
  if (!bin) {
    if (ipTarget?.ip) {
      return executeTcpIpRawPrint(filePath, ipTarget.ip, ipTarget.port || 9100);
    }
    throw new Error('SumatraPDF executable not found. Please install SumatraPDF or provide path in config.');
  }

  const printSettings = buildSumatraSettings(settings);
  const cleanName = (printerName || '').trim();
  const isGeneric = ['bw', 'colour', 'color', 'photo', 'both', 'default printer', 'b&w printer', 'colour printer', 'color printer', 'photo printer'].includes(cleanName.toLowerCase());
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanName);
  const isDefaultTarget = !cleanName || cleanName === 'Default Printer' || isUuid || isGeneric;
  const targetArgs = isDefaultTarget ? ['-print-to-default'] : ['-print-to', cleanName];

  try {
    const { stdout, stderr } = await execFileAsync(bin, [...targetArgs, '-print-settings', printSettings, '-silent', filePath], { timeout: 60000 });
    return { success: true, stdout, stderr };
  } catch (err: any) {
    // 1. If targeted print failed due to driver rejecting advanced -print-settings, retry same printer with safe minimal options
    if (!isDefaultTarget) {
      try {
        const safeSettings = settings.copies && settings.copies > 1 ? `${settings.copies}x,fit` : 'fit';
        const { stdout, stderr } = await execFileAsync(bin, [...targetArgs, '-print-settings', safeSettings, '-silent', filePath], { timeout: 60000 });
        return { success: true, stdout, stderr };
      } catch (_) {
        // 2. Fallback: print with only copies if > 1, then pure minimal silent print
        if (settings.copies && settings.copies > 1) {
          try {
            const { stdout, stderr } = await execFileAsync(bin, [...targetArgs, '-print-settings', `${settings.copies}x`, '-silent', filePath], { timeout: 60000 });
            return { success: true, stdout, stderr };
          } catch (_) {}
        }
        try {
          const { stdout, stderr } = await execFileAsync(bin, [...targetArgs, '-silent', filePath], { timeout: 60000 });
          return { success: true, stdout, stderr };
        } catch (_) {}
      }
    }
    // 3. If local Windows spooler queue isn't mapped and IP target exists, stream directly over LAN TCP port
    if (ipTarget?.ip) {
      return executeTcpIpRawPrint(filePath, ipTarget.ip, ipTarget.port || 9100);
    }
    throw new Error(`SumatraPDF print failed for "${printerName || 'default'}": ${err.message}`);
  }
}
