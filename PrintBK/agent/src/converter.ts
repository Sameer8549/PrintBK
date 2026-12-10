import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { exec } from 'child_process';
import util from 'util';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const execAsync = util.promisify(exec);

function sanitizeForWinAnsi(str: string): string {
  return String(str || '')
    .replace(/\u2022/g, '*')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ');
}

function decodeXmlEntities(str: string): string {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 32));
}

function extractZipEntries(buf: Buffer): Record<string, Buffer> {
  const entries: Record<string, Buffer> = {};
  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let ptr = cdOffset;
  const cdEnd = Math.min(buf.length, cdOffset + cdSize);

  while (ptr + 46 <= cdEnd && buf.readUInt32LE(ptr) === 0x02014b50) {
    const compression = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const fileName = buf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/') || localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = Math.min(buf.length, dataStart + compressedSize);
    const slice = buf.slice(dataStart, dataEnd);
    try {
      if (compression === 0) entries[fileName] = slice;
      else if (compression === 8) entries[fileName] = zlib.inflateRawSync(slice);
    } catch (_) {}
  }
  return entries;
}

async function renderLinesToPdf(lines: string[], expectedPdfPath: string): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fontSize = 11;
  const lineHeight = 14;
  const margin = 48;
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const printableWidth = pageWidth - 2 * margin;
  const printableHeight = pageHeight - 2 * margin;
  const linesPerPage = Math.max(1, Math.floor(printableHeight / lineHeight));

  const wrappedLines: string[] = [];
  for (const rawLine of lines) {
    const clean = sanitizeForWinAnsi(rawLine).trimEnd();
    if (!clean) {
      wrappedLines.push('');
      continue;
    }
    let currentLine = '';
    for (const word of clean.split(/\s+/)) {
      const testLine = currentLine ? `${currentLine} ${word}` : word;
      if (font.widthOfTextAtSize(testLine, fontSize) > printableWidth && currentLine) {
        wrappedLines.push(currentLine);
        currentLine = word;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine) wrappedLines.push(currentLine);
  }

  // Trim trailing empty lines so an extra blank page is never emitted
  while (wrappedLines.length > 0 && !wrappedLines[wrappedLines.length - 1].trim()) {
    wrappedLines.pop();
  }

  if (wrappedLines.length === 0) {
    throw new Error('Document contains no extractable printable content');
  }

  for (let i = 0; i < wrappedLines.length; i += linesPerPage) {
    const page = doc.addPage([pageWidth, pageHeight]);
    const chunk = wrappedLines.slice(i, i + linesPerPage);
    let y = pageHeight - margin - fontSize;
    for (const line of chunk) {
      if (line) {
        page.drawText(line, { x: margin, y, size: fontSize, font, color: rgb(0, 0, 0) });
      }
      y -= lineHeight;
    }
  }

  const pdfBytes = await doc.save();
  fs.writeFileSync(expectedPdfPath, pdfBytes);
  return expectedPdfPath;
}

async function convertOfficeZipFallback(inputPath: string, ext: string, expectedPdfPath: string): Promise<string | null> {
  try {
    const buf = fs.readFileSync(inputPath);
    const entries = extractZipEntries(buf);
    const entryNames = Object.keys(entries);
    if (entryNames.length === 0) return null;

    if (ext === '.docx') {
      const xmlBytes = entries['word/document.xml'];
      const docXml = xmlBytes ? xmlBytes.toString('utf8') : '';
      const paras = docXml.split(/<\/w:p>/);
      const lines: string[] = [];
      for (const p of paras) {
        const texts = Array.from(p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>|<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
          .map(m => decodeXmlEntities(m[1] ?? m[2] ?? ''))
          .join('');
        if (texts.trim()) lines.push(texts);
        else if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      }
      if (lines.some(l => l.trim().length > 0)) {
        return await renderLinesToPdf(lines, expectedPdfPath);
      }
      // Image-only .docx fallback: embed word/media/* images cleanly
      const mediaNames = entryNames.filter(n => /^word\/media\/.+\.(png|jpe?g)$/i.test(n)).sort();
      if (mediaNames.length > 0) {
        const doc = await PDFDocument.create();
        for (const mn of mediaNames) {
          try {
            const imgBytes = entries[mn];
            const img = mn.toLowerCase().endsWith('.png') ? await doc.embedPng(imgBytes) : await doc.embedJpg(imgBytes);
            const { width, height } = img.scale(1);
            const page = doc.addPage([595.28, 841.89]);
            const scale = Math.min((595.28 - 40) / width, (841.89 - 40) / height);
            const dw = width * scale;
            const dh = height * scale;
            page.drawImage(img, { x: (595.28 - dw) / 2, y: (841.89 - dh) / 2, width: dw, height: dh });
          } catch (_) {}
        }
        if (doc.getPageCount() > 0) {
          fs.writeFileSync(expectedPdfPath, await doc.save());
          return expectedPdfPath;
        }
      }
    } else if (ext === '.pptx') {
      const slideNames = entryNames
        .filter(n => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
        .sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0));
      const lines: string[] = [];
      for (const sn of slideNames) {
        const slideXml = entries[sn].toString('utf8');
        const texts = Array.from(slideXml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)).map(m => decodeXmlEntities(m[1]));
        if (texts.some(t => t.trim())) {
          lines.push(...texts.filter(t => t.trim()));
          lines.push('');
        }
      }
      if (lines.some(l => l.trim().length > 0)) {
        return await renderLinesToPdf(lines, expectedPdfPath);
      }
    } else if (ext === '.xlsx') {
      const sharedStringsXml = entries['xl/sharedStrings.xml']?.toString('utf8') || '';
      const sharedStrings = Array.from(sharedStringsXml.matchAll(/<si>([\s\S]*?)<\/si>/g)).map(m =>
        Array.from(m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)).map(tm => decodeXmlEntities(tm[1])).join('')
      );
      const sheetNames = entryNames
        .filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
        .sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0));
      const lines: string[] = [];
      for (const sn of sheetNames) {
        const sheetXml = entries[sn].toString('utf8');
        for (const rowMatch of sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
          const rowVals: string[] = [];
          for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
            const attrs = cellMatch[1];
            const body = cellMatch[2];
            const typeMatch = /t="([^"]+)"/.exec(attrs);
            const cellType = typeMatch ? typeMatch[1] : '';
            const valMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
            const inlineMatch = /<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/.exec(body);
            let cellText = '';
            if (inlineMatch) cellText = decodeXmlEntities(inlineMatch[1]);
            else if (valMatch) {
              cellText = cellType === 's' ? (sharedStrings[Number(valMatch[1])] ?? '') : decodeXmlEntities(valMatch[1]);
            }
            if (cellText.trim()) rowVals.push(cellText.trim());
          }
          if (rowVals.length > 0) lines.push(rowVals.join(' | '));
        }
      }
      if (lines.length > 0) {
        return await renderLinesToPdf(lines, expectedPdfPath);
      }
    }
  } catch (err: any) {
    console.warn(`[Converter] Pure-JS Office ZIP fallback failed: ${err.message}`);
  }
  return null;
}

export function findLibreOfficeBinary(explicitPath?: string): string | null {
  if (explicitPath && fs.existsSync(explicitPath)) {
    return explicitPath;
  }

  const candidates = [
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    '/usr/bin/soffice',
    '/usr/local/bin/soffice',
    '/Applications/LibreOffice.app/Contents/MacOS/soffice'
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  return null;
}

export async function convertToPdf(
  inputPath: string,
  outDir: string,
  explicitSofficePath?: string
): Promise<string> {
  const ext = path.extname(inputPath).toLowerCase();
  const baseName = path.basename(inputPath, ext);
  const expectedPdfPath = path.join(outDir, `${baseName}.pdf`);

  if (ext === '.pdf') {
    return inputPath;
  }

  // 1. Check if the file is already an authentic PDF (regardless of current extension or if saved as .bin)
  try {
    const fd = fs.openSync(inputPath, 'r');
    const header = Buffer.alloc(5);
    fs.readSync(fd, header, 0, 5, 0);
    fs.closeSync(fd);
    if (header.toString('utf8').startsWith('%PDF')) {
      if (inputPath !== expectedPdfPath) {
        fs.copyFileSync(inputPath, expectedPdfPath);
      }
      return expectedPdfPath;
    }
  } catch (_) {}

  // 2. Native image-to-PDF embedding using pdf-lib (+ mupdf raster fallback for WEBP/BMP/CMYK JPEG)
  if (['.jpg', '.jpeg', '.png', '.bmp', '.webp'].includes(ext)) {
    try {
      const imgBytes = fs.readFileSync(inputPath);
      const doc = await PDFDocument.create();
      let image;
      if (ext === '.png') {
        image = await doc.embedPng(imgBytes);
      } else if (ext === '.jpg' || ext === '.jpeg') {
        try {
          image = await doc.embedJpg(imgBytes);
        } catch {
          const mupdf: any = await import('mupdf');
          const mDoc = mupdf.Document.openDocument(imgBytes, 'image/jpeg');
          const pix = mDoc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
          image = await doc.embedPng(pix.asPNG());
        }
      } else {
        const mupdf: any = await import('mupdf');
        const mime = ext === '.webp' ? 'image/webp' : 'image/bmp';
        const mDoc = mupdf.Document.openDocument(imgBytes, mime);
        const pix = mDoc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
        image = await doc.embedPng(pix.asPNG());
      }
      const { width, height } = image.scale(1);
      const isLandscape = width > height;
      const ratio = Math.max(width, height) / Math.min(width, height);
      // If photo aspect ratio is 4x6 (1.5) or marked photo, match 4x6 photographic dimensions (288 x 432 pt)
      let pageWidth = 595.28;
      let pageHeight = 841.89;
      if (Math.abs(ratio - 1.5) < 0.05 || inputPath.toLowerCase().includes('4x6') || inputPath.toLowerCase().includes('4×6')) {
        pageWidth = isLandscape ? 432 : 288;
        pageHeight = isLandscape ? 288 : 432;
      } else if (Math.abs(ratio - 1.0) < 0.05 || inputPath.toLowerCase().includes('square') || inputPath.toLowerCase().includes('8x8')) {
        pageWidth = 576;
        pageHeight = 576;
      } else {
        pageWidth = isLandscape ? 841.89 : 595.28;
        pageHeight = isLandscape ? 595.28 : 841.89;
      }
      const page = doc.addPage([pageWidth, pageHeight]);
      // Full photo paper fill: scale edge-to-edge without white borders
      const scaleX = pageWidth / width;
      const scaleY = pageHeight / height;
      const scale = Math.max(scaleX, scaleY);
      const imgWidth = width * scale;
      const imgHeight = height * scale;
      const x = (pageWidth - imgWidth) / 2;
      const y = (pageHeight - imgHeight) / 2;
      page.drawImage(image, { x, y, width: imgWidth, height: imgHeight });
      const pdfBytes = await doc.save();
      fs.writeFileSync(expectedPdfPath, pdfBytes);
      return expectedPdfPath;
    } catch (imgErr: any) {
      console.warn(`[Converter] Native image-to-PDF conversion failed: ${imgErr.message}`);
    }
  }

  // 2b. Native Text-to-PDF conversion for .txt files
  if (ext === '.txt') {
    try {
      const textContent = fs.readFileSync(inputPath, 'utf8');
      return await renderLinesToPdf(textContent.split(/\r?\n/), expectedPdfPath);
    } catch (txtErr: any) {
      console.warn(`[Converter] Native text-to-PDF failed: ${txtErr.message}`);
    }
  }

  const soffice = findLibreOfficeBinary(explicitSofficePath);

  if (soffice) {
    try {
      const cmd = `"${soffice}" --headless --convert-to pdf "${inputPath}" --outdir "${outDir}"`;
      await execAsync(cmd, { timeout: 30000 });
      if (fs.existsSync(expectedPdfPath)) {
        return expectedPdfPath;
      }
    } catch (err: any) {
      console.warn(`[Converter] LibreOffice conversion failed: ${err.message}`);
    }
  }

  // Windows PowerShell MS Word COM Automation Fallback
  if (process.platform === 'win32' && (ext === '.docx' || ext === '.doc')) {
    try {
      const safeIn = inputPath.replace(/'/g, "''");
      const safeOut = expectedPdfPath.replace(/'/g, "''");
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        '$word = $null',
        'try {',
        '  $word = New-Object -ComObject Word.Application',
        '  $word.Visible = $false',
        '  $word.DisplayAlerts = 0',
        `  $doc = $word.Documents.Open('${safeIn}', $false, $true)`,
        `  $doc.SaveAs([ref]'${safeOut}', [ref]17)`,
        '  $doc.Close($false)',
        '} finally {',
        '  if ($word) { $word.Quit() }',
        '}',
      ].join('\n');
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      await execAsync(`powershell -NoProfile -EncodedCommand ${encoded}`, { timeout: 20000 });
      if (fs.existsSync(expectedPdfPath)) {
        return expectedPdfPath;
      }
    } catch (err: any) {
      console.warn(`[Converter] Word COM automation fallback failed: ${err.message}`);
    }
  }

  // Pure-JS Office ZIP XML fallback (.docx / .pptx / .xlsx) so jobs never stall without LibreOffice/Word
  if (['.docx', '.pptx', '.xlsx'].includes(ext)) {
    const zipFallbackPath = await convertOfficeZipFallback(inputPath, ext, expectedPdfPath);
    if (zipFallbackPath) {
      return zipFallbackPath;
    }
  }

  throw new Error(`Cannot convert ${ext} to PDF: LibreOffice or MS Office not installed on shop PC.`);
}
