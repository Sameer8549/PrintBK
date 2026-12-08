import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import { execFile } from 'child_process';
import { pathToFileURL } from 'url';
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
  docTitle?: string;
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

async function tryRenameWindowsSpoolJob(
  printerName: string,
  matchFragment: string,
  docTitle: string
): Promise<void> {
  if (process.platform !== 'win32' || !printerName || !docTitle) return;
  const escapedPrinter = printerName.replace(/'/g, "''");
  const escapedMatch = matchFragment.replace(/'/g, "''");
  const escapedTitle = docTitle.replace(/'/g, "''");

  const psScript = `
$printer = '${escapedPrinter}'
$matchFrag = '${escapedMatch}'
$newTitle = '${escapedTitle}'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class PrintBKSpoolRenamer {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct JOB_INFO_1 {
    public uint JobId;
    public string pPrinterName;
    public string pMachineName;
    public string pUserName;
    public string pDocument;
    public string pDatatype;
    public string pStatus;
    public uint Status;
    public uint Priority;
    public uint Position;
    public uint TotalPages;
    public uint PagesPrinted;
    public short wYear, wMonth, wDayOfWeek, wDay, wHour, wMinute, wSecond, wMilliseconds;
  }
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool EnumJobs(IntPtr hPrinter, uint FirstJob, uint NoJobs, uint Level, IntPtr pJob, uint cbBuf, out uint pcbNeeded, out uint pcReturned);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool SetJob(IntPtr hPrinter, uint JobId, uint Level, IntPtr pJob, uint Command);
  public static bool RenameMatching(string printerName, string fragment, string title) {
    IntPtr h;
    if (!OpenPrinter(printerName, out h, IntPtr.Zero)) return false;
    try {
      uint needed = 0, returned = 0;
      EnumJobs(h, 0, 64, 1, IntPtr.Zero, 0, out needed, out returned);
      if (needed == 0) return false;
      IntPtr buf = Marshal.AllocHGlobal((int)needed);
      try {
        if (!EnumJobs(h, 0, 64, 1, buf, needed, out needed, out returned)) return false;
        int structSize = Marshal.SizeOf<JOB_INFO_1>();
        bool anyRenamed = false;
        for (int i = 0; i < (int)returned; i++) {
          IntPtr ptr = IntPtr.Add(buf, i * structSize);
          var info = Marshal.PtrToStructure<JOB_INFO_1>(ptr);
          if (!string.IsNullOrEmpty(info.pDocument) && info.pDocument.IndexOf(fragment, StringComparison.OrdinalIgnoreCase) >= 0) {
            info.pDocument = title;
            info.Position = 0;
            IntPtr outBuf = Marshal.AllocHGlobal(structSize);
            try {
              Marshal.StructureToPtr(info, outBuf, false);
              if (SetJob(h, info.JobId, 1, outBuf, 0)) anyRenamed = true;
            } finally { Marshal.FreeHGlobal(outBuf); }
          }
        }
        return anyRenamed;
      } finally { Marshal.FreeHGlobal(buf); }
    } finally { ClosePrinter(h); }
  }
}
"@ -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 16; $i++) {
  if ([PrintBKSpoolRenamer]::RenameMatching($printer, $matchFrag, $newTitle)) { break }
  Start-Sleep -Milliseconds 60
}
`;
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 4000 });
  } catch (_) {}
}

function getAgentModuleDir(): string {
  try {
    if (typeof __dirname !== 'undefined') return __dirname;
  } catch (_) {}
  try {
    const getMetaUrl = new Function('try { return import.meta.url; } catch (_) { return null; }');
    const metaUrl = getMetaUrl();
    if (metaUrl) {
      return path.dirname(new URL(metaUrl).pathname.replace(/^\/([a-zA-Z]:)/, '$1'));
    }
  } catch (_) {}
  return process.cwd();
}

export function findPrintBKSpoolerBinary(explicitPath?: string): string | null {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }
  const resourcesDir = (process as any).resourcesPath;
  const execDir = path.dirname(process.execPath || '');
  const moduleDir = getAgentModuleDir();

  const candidates = [
    resourcesDir ? path.join(resourcesDir, 'bin', 'PrintBKSpooler.exe') : '',
    resourcesDir ? path.join(resourcesDir, 'PrintBKSpooler.exe') : '',
    execDir ? path.join(execDir, 'resources', 'bin', 'PrintBKSpooler.exe') : '',
    path.resolve(process.cwd(), 'PrintBK/counter-app/bin/PrintBKSpooler.exe'),
    path.resolve(process.cwd(), 'counter-app/bin/PrintBKSpooler.exe'),
    path.resolve(process.cwd(), 'PrintBK/agent/bin/PrintBKSpooler.exe'),
    path.resolve(process.cwd(), 'agent/bin/PrintBKSpooler.exe'),
    path.resolve(moduleDir, '../../counter-app/bin/PrintBKSpooler.exe'),
    path.resolve(moduleDir, '../../../counter-app/bin/PrintBKSpooler.exe'),
    path.join(process.cwd(), 'bin', 'PrintBKSpooler.exe'),
    path.resolve(moduleDir, '../bin/PrintBKSpooler.exe'),
    path.resolve(moduleDir, '../../bin/PrintBKSpooler.exe'),
    path.resolve(moduleDir, '../../../bin/PrintBKSpooler.exe')
  ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

function resolveMupdfModuleSpec(): string {
  const resourcesDir = (process as any).resourcesPath;
  const execDir = path.dirname(process.execPath || '');
  const moduleDir = getAgentModuleDir();

  const candidates = [
    resourcesDir ? path.join(resourcesDir, 'mupdf', 'dist', 'mupdf.js') : '',
    execDir ? path.join(execDir, 'resources', 'mupdf', 'dist', 'mupdf.js') : '',
    path.resolve(process.cwd(), 'node_modules', 'mupdf', 'dist', 'mupdf.js'),
    path.resolve(process.cwd(), 'PrintBK', 'agent', 'node_modules', 'mupdf', 'dist', 'mupdf.js'),
    path.resolve(moduleDir, '../node_modules/mupdf/dist/mupdf.js'),
    path.resolve(moduleDir, '../../node_modules/mupdf/dist/mupdf.js'),
    path.resolve(moduleDir, '../../../node_modules/mupdf/dist/mupdf.js'),
    path.resolve(moduleDir, '../../mupdf/dist/mupdf.js'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return pathToFileURL(c).href;
    }
  }
  return 'mupdf';
}

let cachedMupdfPromise: Promise<any> | null = null;

function getCachedMupdf(): Promise<any> {
  if (!cachedMupdfPromise) {
    const dynamicImport = new Function('m', 'return import(m)') as (m: string) => Promise<any>;
    cachedMupdfPromise = dynamicImport(resolveMupdfModuleSpec()).catch((err) => {
      cachedMupdfPromise = null;
      throw err;
    });
  }
  return cachedMupdfPromise;
}

/**
 * Encode raw 24-bit BGR pixels into a top-down uncompressed Windows BMP buffer.
 * Uses MuPDF native DeviceBGR so zero JS RGB->BGR loops are required (~20x faster on multi-page PDFs).
 */
function encodeBgrToTopDownBmp(width: number, height: number, bgrPixels: Uint8Array, dpi = 150): Buffer {
  const rowStride = (width * 3 + 3) & ~3;
  const pixelBytes = rowStride * height;
  const buf = Buffer.allocUnsafe(54 + pixelBytes);

  // BITMAPFILEHEADER (14 bytes)
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  buf.writeUInt32LE(54 + pixelBytes, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);

  // BITMAPINFOHEADER (40 bytes), negative biHeight => top-down scanline order
  const ppm = Math.round(dpi / 0.0254);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(-height, 22);
  buf.writeUInt16LE(1, 26); // biPlanes
  buf.writeUInt16LE(24, 28); // biBitCount
  buf.writeUInt32LE(0, 30); // BI_RGB
  buf.writeUInt32LE(pixelBytes, 34);
  buf.writeInt32LE(ppm, 38);
  buf.writeInt32LE(ppm, 42);
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);

  const srcStride = width * 3;
  const srcBuf = Buffer.from(bgrPixels.buffer, bgrPixels.byteOffset, Math.min(bgrPixels.byteLength, srcStride * height));
  if (rowStride === srcStride) {
    srcBuf.copy(buf, 54, 0, srcStride * height);
  } else {
    for (let y = 0; y < height; y++) {
      const srcOff = y * srcStride;
      const dstOff = 54 + y * rowStride;
      srcBuf.copy(buf, dstOff, srcOff, srcOff + srcStride);
      buf.fill(0, dstOff + srcStride, dstOff + rowStride);
    }
  }
  return buf;
}

async function renderPdfPagesWithMupdf(filePath: string, outDir: string, dpi = 150): Promise<number> {
  const mupdf = await getCachedMupdf();
  const pdfBytes = fs.readFileSync(filePath);
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  const count = doc.countPages();
  const matrix = mupdf.Matrix.scale(dpi / 72, dpi / 72);
  const bgrSpace = (mupdf.ColorSpace as any).DeviceBGR || mupdf.ColorSpace.DeviceRGB;
  const usesNativeBgr = bgrSpace === (mupdf.ColorSpace as any).DeviceBGR;
  try {
    for (let i = 0; i < count; i++) {
      const page = doc.loadPage(i);
      const pix = page.toPixmap(matrix, bgrSpace, false, false);
      try {
        const w = typeof pix.getWidth === 'function' ? pix.getWidth() : 0;
        const h = typeof pix.getHeight === 'function' ? pix.getHeight() : 0;
        const pixels = typeof pix.getPixels === 'function' ? pix.getPixels() : null;
        if (w > 0 && h > 0 && pixels && pixels.length >= w * h * 3 && usesNativeBgr) {
          const bmpBuf = encodeBgrToTopDownBmp(w, h, pixels, dpi);
          const outBmp = path.join(outDir, `page_${String(i + 1).padStart(4, '0')}.bmp`);
          fs.writeFileSync(outBmp, bmpBuf);
        } else {
          const png = pix.asPNG();
          const outPng = path.join(outDir, `page_${String(i + 1).padStart(4, '0')}.png`);
          fs.writeFileSync(outPng, png);
        }
      } finally {
        pix.destroy();
        page.destroy();
      }
    }
  } finally {
    doc.destroy();
  }
  return count;
}

async function executeNativeWindowsSpool(
  filePath: string,
  printerName: string,
  settings: PrintSettings,
  explicitSpoolerPath?: string
): Promise<{ success: boolean; stdout: string; stderr: string } | null> {
  if (process.platform !== 'win32' || process.env.PRINTBK_DISABLE_NATIVE_SPOOLER === '1') {
    return null;
  }
  const spoolerBin = findPrintBKSpoolerBinary(explicitSpoolerPath);
  if (!spoolerBin) {
    return null;
  }

  const cleanDocTitle = (settings.docTitle || path.basename(filePath, path.extname(filePath)) || 'PrintBK Order')
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .trim();

  const tempPagesDir = path.join(os.tmpdir(), `pbk_pages_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(tempPagesDir, { recursive: true });

  // Use 300 DPI for 4x6 photo sheets; 150 DPI for colour documents; 120 DPI fast-path for standard B&W docs
  const isPhotoPaper = String(settings.paper || '').toLowerCase() === '4x6';
  const isColorMode = String(settings.color || '').toLowerCase() !== 'monochrome';
  const targetDpi = isPhotoPaper ? 300 : (isColorMode ? 150 : 120);

  try {
    const pageCount = await renderPdfPagesWithMupdf(filePath, tempPagesDir, targetDpi);
    if (pageCount <= 0) {
      return null;
    }

    const args = [
      '--pages-dir', tempPagesDir,
      '--printer', printerName,
      '--title', cleanDocTitle,
      '--copies', String(Math.max(1, Number(settings.copies || 1))),
      '--duplex', settings.duplex || 'simplex',
      '--color', settings.color || 'monochrome',
      '--paper', settings.paper || 'A4'
    ];
    const { stdout, stderr } = await execFileAsync(spoolerBin, args, { timeout: 120000 });
    return { success: true, stdout, stderr };
  } finally {
    try {
      fs.rmSync(tempPagesDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

export async function executeSumatraPrint(
  filePath: string,
  printerName: string,
  settings: PrintSettings,
  sumatraBinPath?: string,
  ipTarget?: { ip: string; port: number; protocol?: 'raw' | 'lpr' } | null
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const cleanName = (printerName || '').trim();
  const isGeneric = ['bw', 'colour', 'color', 'photo', 'both', 'default printer', 'b&w printer', 'colour printer', 'color printer', 'photo printer'].includes(cleanName.toLowerCase());
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanName);
  const isDefaultTarget = !cleanName || cleanName === 'Default Printer' || isUuid || isGeneric;

  // Primary Windows path: MuPDF rasterize + PrintBKSpooler.exe GDI+ spooling.
  // Guarantees clean DOCINFO.lpszDocName ("Order #1088") at StartDocW time across ALL physical printers (Canon, HP, Epson, etc.).
  if (process.platform === 'win32' && !ipTarget?.ip) {
    try {
      const nativeRes = await executeNativeWindowsSpool(filePath, isDefaultTarget ? '' : cleanName, settings);
      if (nativeRes?.success) {
        return nativeRes;
      }
    } catch (nativeErr: any) {
      console.warn(`[Spooler] Native GDI+ spooler fell back to SumatraPDF: ${nativeErr?.message || nativeErr}`);
    }
  }

  const bin = findSumatraBinary(sumatraBinPath);
  if (!bin) {
    if (ipTarget?.ip) {
      return executeTcpIpRawPrint(filePath, ipTarget.ip, ipTarget.port || 9100);
    }
    throw new Error('SumatraPDF executable not found. Please install SumatraPDF or provide path in config.');
  }

  const printSettings = buildSumatraSettings(settings);
  const targetArgs = isDefaultTarget ? ['-print-to-default'] : ['-print-to', cleanName];
  const renamePromise = (settings.docTitle && !isDefaultTarget && !ipTarget?.ip)
    ? tryRenameWindowsSpoolJob(cleanName, path.basename(filePath), settings.docTitle)
    : Promise.resolve();

  try {
    const { stdout, stderr } = await execFileAsync(bin, [...targetArgs, '-print-settings', printSettings, '-silent', filePath], { timeout: 60000 });
    await renamePromise.catch(() => {});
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
