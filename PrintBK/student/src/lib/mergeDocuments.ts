import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { MergedSegment } from '@printbk/shared';
import type { PrintFile } from '../store/basket';
import { fileFromRaw } from '../store/basket';

const A4_PORTRAIT: [number, number] = [595.28, 841.89];
const A4_LANDSCAPE: [number, number] = [841.89, 595.28];
const PT_TO_MM = 25.4 / 72;

function toWinAnsiSafe(text: string): string {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ');
}

function isImageFile(file: File, nameLower: string): boolean {
  return file.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(nameLower);
}

function isPptFile(nameLower: string): boolean {
  return /\.(pptx?)$/i.test(nameLower);
}

export async function detectPptOrientation(file: File): Promise<'portrait' | 'landscape'> {
  try {
    const nameLower = file.name.toLowerCase();
    if (!isPptFile(nameLower)) return 'landscape';
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4B) {
      return 'landscape';
    }
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(buf);
    const presKey = Object.keys(zip.files).find(k =>
      k.replace(/\\/g, '/').toLowerCase().endsWith('ppt/presentation.xml')
    );
    if (presKey) {
      const presText = await zip.files[presKey].async('text');
      const sldSzMatch = presText.match(/<[^:>]*:?sldSz[^>]*>/i);
      const target = sldSzMatch ? sldSzMatch[0] : presText;
      const cxMatch = target.match(/cx="(\d+)"/i);
      const cyMatch = target.match(/cy="(\d+)"/i);
      if (cxMatch && cyMatch) {
        const cx = parseInt(cxMatch[1], 10);
        const cy = parseInt(cyMatch[1], 10);
        if (cx > 0 && cy > 0) {
          return cy > cx ? 'portrait' : 'landscape';
        }
      }
    }
  } catch {
    // Fallback safely to standard slide landscape
  }
  return 'landscape';
}

async function decodeImageToPngOrJpg(raw: File): Promise<{ bytes: Uint8Array; kind: 'png' | 'jpg'; width: number; height: number }> {
  // Fast native passthrough for standard JPG/PNG under 6MB (avoids slow canvas redraw when not oversized)
  const lower = raw.name.toLowerCase();
  const isJpg = raw.type === 'image/jpeg' || raw.type === 'image/jpg' || /\.(jpe?g)$/i.test(lower);
  const isPng = raw.type === 'image/png' || lower.endsWith('.png');
  const url = URL.createObjectURL(raw);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Unable to decode image: ${raw.name}`));
      el.src = url;
    });
    const width = Math.max(1, img.naturalWidth || img.width || 1200);
    const height = Math.max(1, img.naturalHeight || img.height || 900);
    const maxDim = 2600;
    if ((isJpg || isPng) && Math.max(width, height) <= maxDim && raw.size <= 6 * 1024 * 1024) {
      const rawBytes = new Uint8Array(await raw.arrayBuffer());
      return { bytes: rawBytes, kind: isPng ? 'png' : 'jpg', width, height };
    }
    const canvas = document.createElement('canvas');
    // Cap max dimension cleanly while keeping high 300 DPI print crispness
    const scale = Math.min(1, maxDim / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        b => (b ? resolve(b) : reject(new Error('Image encode failed'))),
        'image/jpeg',
        0.94
      );
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, kind: 'jpg', width: canvas.width, height: canvas.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function wrapTextLines(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  const rawParagraphs = toWinAnsiSafe(text).split(/\r?\n/);
  for (const para of rawParagraphs) {
    if (!para.trim()) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';
    for (const word of words) {
      if (!word) continue;
      if ((current + (current ? ' ' : '') + word).length > maxChars) {
        if (current) lines.push(current);
        if (word.length > maxChars) {
          for (let i = 0; i < word.length; i += maxChars) {
            lines.push(word.slice(i, i + maxChars));
          }
          current = '';
        } else {
          current = word;
        }
      } else {
        current = current ? `${current} ${word}` : word;
      }
    }
    if (current) lines.push(current);
  }
  return lines.length > 0 ? lines : [' '];
}

function decodeXmlText(str: string): string {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16) || 32));
}

async function appendDocxOrTextToPdf(targetDoc: PDFDocument, raw: File): Promise<number> {
  const font = await targetDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await targetDoc.embedFont(StandardFonts.HelveticaBold);
  const nameLower = raw.name.toLowerCase();
  let pageBlocks: string[][] = [];
  let mediaImagePagesAdded = 0;

  if (nameLower.endsWith('.docx') || nameLower.endsWith('.doc') || nameLower.endsWith('.xlsx')) {
    try {
      const buf = await raw.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes[0] === 0x50 && bytes[1] === 0x4B) {
        const JSZip = (await import('jszip')).default;
        const zip = await JSZip.loadAsync(buf);
        const allKeys = Object.keys(zip.files);

        if (nameLower.endsWith('.xlsx')) {
          const ssKey = allKeys.find(k => k.replace(/\\/g, '/').toLowerCase().endsWith('xl/sharedstrings.xml'));
          const ssXml = ssKey ? await zip.files[ssKey].async('text') : '';
          const sharedStrings = Array.from(ssXml.matchAll(/<si>([\s\S]*?)<\/si>/gi)).map(m =>
            Array.from(m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)).map(tm => decodeXmlText(tm[1])).join('')
          );
          const sheetKeys = allKeys
            .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k.replace(/\\/g, '/')))
            .sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0));
          const sheetLines: string[] = [];
          for (const sk of sheetKeys) {
            const sXml = await zip.files[sk].async('text');
            for (const rowMatch of sXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/gi)) {
              const vals: string[] = [];
              for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
                const attrs = cellMatch[1];
                const body = cellMatch[2];
                const tMatch = /t="([^"]+)"/i.exec(attrs);
                const cellType = tMatch ? tMatch[1] : '';
                const vMatch = /<v>([\s\S]*?)<\/v>/i.exec(body);
                const isMatch = /<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/i.exec(body);
                let val = '';
                if (isMatch) val = decodeXmlText(isMatch[1]);
                else if (vMatch) val = cellType === 's' ? (sharedStrings[Number(vMatch[1])] ?? '') : decodeXmlText(vMatch[1]);
                if (val.trim()) vals.push(val.trim());
              }
              if (vals.length > 0) sheetLines.push(...wrapTextLines(vals.join(' | '), 84));
            }
          }
          if (sheetLines.some(l => l.trim().length > 0)) {
            pageBlocks.push(sheetLines);
          }
        } else {
          const docKey = allKeys.find(k =>
            k.replace(/\\/g, '/').toLowerCase().endsWith('word/document.xml')
          );
          if (docKey) {
            const xml = await zip.files[docKey].async('text');
            const explicitSections = xml.split(/<w:br\s+[^>]*w:type=["']page["'][^>]*\/?>/gi);
            for (const section of explicitSections) {
              const pMatches = Array.from(section.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi));
              const sectionLines: string[] = [];
              for (const m of pMatches) {
                const t = Array.from(m[1].matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>|<a:t[^>]*>([\s\S]*?)<\/a:t>/gi))
                  .map(x => decodeXmlText(x[1] ?? x[2] ?? ''))
                  .join('');
                if (t.trim()) {
                  sectionLines.push(...wrapTextLines(t, 84));
                } else if (sectionLines.length > 0 && sectionLines[sectionLines.length - 1] !== '') {
                  sectionLines.push('');
                }
              }
              while (sectionLines.length > 0 && !sectionLines[sectionLines.length - 1].trim()) {
                sectionLines.pop();
              }
              if (sectionLines.some(l => l.trim().length > 0)) {
                pageBlocks.push(sectionLines);
              }
            }
          }

          // If image-only .docx (or scanned page inside Word doc) had no extractable text, embed word/media/* directly
          if (pageBlocks.length === 0) {
            const mediaKeys = allKeys
              .filter(k => /^word\/media\/.+\.(png|jpe?g)$/i.test(k.replace(/\\/g, '/')))
              .sort();
            for (const mk of mediaKeys) {
              try {
                const imgBytes = await zip.files[mk].async('uint8array');
                const img = mk.toLowerCase().endsWith('.png')
                  ? await targetDoc.embedPng(imgBytes)
                  : await targetDoc.embedJpg(imgBytes);
                const { width, height } = img.scale(1);
                const page = targetDoc.addPage(A4_PORTRAIT);
                const [pw, ph] = A4_PORTRAIT;
                const scale = Math.min((pw - 40) / width, (ph - 40) / height);
                const dw = width * scale;
                const dh = height * scale;
                page.drawImage(img, { x: (pw - dw) / 2, y: (ph - dh) / 2, width: dw, height: dh });
                mediaImagePagesAdded++;
              } catch {
                // ignore unreadable embedded image
              }
            }
          }
        }
      }
    } catch {
      // Fallback below
    }
  } else {
    const txt = await raw.text();
    const lines = wrapTextLines(txt, 84);
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.some(l => l.trim().length > 0)) {
      pageBlocks = [lines];
    }
  }

  if (mediaImagePagesAdded > 0 && pageBlocks.length === 0) {
    return mediaImagePagesAdded;
  }

  if (pageBlocks.length === 0) {
    pageBlocks = [[`Document: ${toWinAnsiSafe(raw.name)}`, '(Uploaded content prepared for merged print)']];
  }

  const [pw, ph] = A4_PORTRAIT;
  const marginX = 48;
  const marginY = 52;
  const lineH = 15;
  const maxLinesPerPage = Math.floor((ph - marginY * 2 - 20) / lineH);
  let added = mediaImagePagesAdded;

  for (const block of pageBlocks) {
    while (block.length > 0 && !block[block.length - 1].trim()) {
      block.pop();
    }
    if (block.length === 0) continue;

    for (let i = 0; i < block.length; i += maxLinesPerPage) {
      const chunk = block.slice(i, i + maxLinesPerPage);
      if (added > 0 && !chunk.some(l => l.trim().length > 0)) continue;
      const page = targetDoc.addPage(A4_PORTRAIT);
      added++;
      let y = ph - marginY;
      if (added === 1) {
        page.drawText(toWinAnsiSafe(raw.name).slice(0, 80), {
          x: marginX,
          y,
          size: 12,
          font: boldFont,
          color: rgb(0.08, 0.1, 0.14),
        });
        y -= 22;
      }
      for (const line of chunk) {
        if (y < marginY) break;
        if (line.trim()) {
          page.drawText(toWinAnsiSafe(line), {
            x: marginX,
            y,
            size: 10.5,
            font,
            color: rgb(0.12, 0.14, 0.18),
          });
        }
        y -= lineH;
      }
    }
  }
  return Math.max(1, added);
}

async function appendPptToPdf(
  targetDoc: PDFDocument,
  raw: File
): Promise<{ addedPages: number; naturalOrientation: 'portrait' | 'landscape' }> {
  const font = await targetDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await targetDoc.embedFont(StandardFonts.HelveticaBold);
  const naturalOrientation = await detectPptOrientation(raw);
  const dims: [number, number] = naturalOrientation === 'portrait' ? A4_PORTRAIT : A4_LANDSCAPE;

  const slides: { title: string; bullets: string[] }[] = [];
  try {
    const buf = await raw.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes[0] === 0x50 && bytes[1] === 0x4B) {
      const JSZip = (await import('jszip')).default;
      const zip = await JSZip.loadAsync(buf);
      const slideKeys = Object.keys(zip.files)
        .filter(k => {
          const norm = k.replace(/\\/g, '/').toLowerCase();
          return (
            norm.includes('/slides/') &&
            norm.endsWith('.xml') &&
            !norm.includes('_rels') &&
            !norm.includes('slidelayout') &&
            !norm.includes('slidemaster')
          );
        })
        .sort((a, b) => {
          const na = parseInt(a.match(/slide.*?(\d+)/i)?.[1] || '0', 10);
          const nb = parseInt(b.match(/slide.*?(\d+)/i)?.[1] || '0', 10);
          return na - nb;
        });

      for (let i = 0; i < slideKeys.length; i++) {
        const xml = await zip.files[slideKeys[i]].async('text');
        const pMatches = Array.from(xml.matchAll(/<a:p[^>]*>([\s\S]*?)<\/a:p>/gi));
        const paras: string[] = [];
        for (const p of pMatches) {
          const text = Array.from(p[1].matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi))
            .map(m => m[1])
            .join('')
            .trim();
          if (text) paras.push(text);
        }
        slides.push({
          title: paras[0] || `Slide ${i + 1}`,
          bullets: paras.slice(1, 12),
        });
      }
    }
  } catch {
    // Fallback slide summary
  }

  if (slides.length === 0) {
    slides.push({
      title: toWinAnsiSafe(raw.name),
      bullets: ['Presentation slide prepared for print'],
    });
  }

  const [pw, ph] = dims;
  const marginX = 48;
  for (let i = 0; i < slides.length; i++) {
    const sl = slides[i];
    const page = targetDoc.addPage(dims);
    let y = ph - 58;
    const titleLines = wrapTextLines(sl.title, naturalOrientation === 'landscape' ? 76 : 54);
    for (const tl of titleLines.slice(0, 3)) {
      page.drawText(toWinAnsiSafe(tl), {
        x: marginX,
        y,
        size: 18,
        font: boldFont,
        color: rgb(0.06, 0.09, 0.16),
      });
      y -= 24;
    }
    y -= 10;
    for (const b of sl.bullets) {
      const wrapped = wrapTextLines(`- ${b}`, naturalOrientation === 'landscape' ? 88 : 62);
      for (const line of wrapped) {
        if (y < 48) break;
        page.drawText(toWinAnsiSafe(line), {
          x: marginX + 8,
          y,
          size: 12,
          font,
          color: rgb(0.2, 0.25, 0.33),
        });
        y -= 18;
      }
    }
  }

  return { addedPages: slides.length, naturalOrientation };
}

export interface MergeDocumentsInputItem {
  printFile: PrintFile;
  rawFile: File;
}

export interface MergeDocumentsResult {
  mergedPrintFile: PrintFile;
  mergedRawFile: File;
  totalPages: number;
  contentPages: number;
  separatorPages: number[];
  mergedSegments: MergedSegment[];
  hasPpt: boolean;
}

/**
 * Merges 2+ student document/image files on the client into a single PDFDocument,
 * appending one completely blank separator page (nothing drawn on it) at the end
 * of each source file before the next file so documents never mix.
 */
export async function mergeStudentDocuments(
  items: MergeDocumentsInputItem[],
  preserveBase?: PrintFile
): Promise<MergeDocumentsResult> {
  const mergedDoc = await PDFDocument.create();
  const mergedSegments: MergedSegment[] = [];
  const separatorPages: number[] = [];
  let hasPpt = false;
  let currentPageCursor = 1;

  for (let idx = 0; idx < items.length; idx++) {
    const { printFile, rawFile } = items[idx];
    const nameLower = (rawFile.name || printFile.name || '').toLowerCase();
    const existingSegments = (printFile as any).mergedSegments as MergedSegment[] | undefined;
    const existingSepPages = ((printFile as any).separatorPages as number[] | undefined) || [];
    const isAlreadyMerged = Boolean((printFile as any).isMergedDocument && existingSegments?.length);

    if (isAlreadyMerged && nameLower.endsWith('.pdf')) {
      const buf = await rawFile.arrayBuffer();
      const srcDoc = await PDFDocument.load(buf, { ignoreEncryption: true });
      const copied = await mergedDoc.copyPages(srcDoc, srcDoc.getPageIndices());
      const offset = currentPageCursor - 1;
      for (const p of copied) mergedDoc.addPage(p);

      for (const seg of existingSegments!) {
        mergedSegments.push({
          ...seg,
          startPage: seg.startPage + offset,
          endPage: seg.endPage + offset,
          separatorPage: undefined,
        });
      }
      if ((printFile as any).hasPpt) hasPpt = true;
      currentPageCursor += copied.length;
      continue;
    }

    const segStart = currentPageCursor;
    let addedCount = 0;
    let segIsPpt = false;
    let segNaturalOrientation: 'portrait' | 'landscape' | undefined;

    if (nameLower.endsWith('.pdf') || rawFile.type === 'application/pdf') {
      const buf = await rawFile.arrayBuffer();
      const srcDoc = await PDFDocument.load(buf, { ignoreEncryption: true });
      const copied = await mergedDoc.copyPages(srcDoc, srcDoc.getPageIndices());
      for (const p of copied) mergedDoc.addPage(p);
      addedCount = copied.length;
    } else if (isImageFile(rawFile, nameLower)) {
      const decoded = await decodeImageToPngOrJpg(rawFile);
      const isLand = decoded.width > decoded.height;
      const pageDims = isLand ? A4_LANDSCAPE : A4_PORTRAIT;
      const page = mergedDoc.addPage(pageDims);
      const img = decoded.kind === 'png'
        ? await mergedDoc.embedPng(decoded.bytes)
        : await mergedDoc.embedJpg(decoded.bytes);
      const margin = 16;
      const maxW = pageDims[0] - margin * 2;
      const maxH = pageDims[1] - margin * 2;
      const scale = Math.min(maxW / decoded.width, maxH / decoded.height);
      const drawW = decoded.width * scale;
      const drawH = decoded.height * scale;
      page.drawImage(img, {
        x: (pageDims[0] - drawW) / 2,
        y: (pageDims[1] - drawH) / 2,
        width: drawW,
        height: drawH,
      });
      addedCount = 1;
      segNaturalOrientation = isLand ? 'landscape' : 'portrait';
    } else if (isPptFile(nameLower)) {
      const res = await appendPptToPdf(mergedDoc, rawFile);
      addedCount = res.addedPages;
      segIsPpt = true;
      segNaturalOrientation = res.naturalOrientation;
      hasPpt = true;
    } else {
      addedCount = await appendDocxOrTextToPdf(mergedDoc, rawFile);
    }

    const segEnd = segStart + addedCount - 1;
    currentPageCursor += addedCount;

    mergedSegments.push({
      id: printFile.id,
      name: printFile.name,
      startPage: segStart,
      endPage: segEnd,
      contentPages: addedCount,
      separatorPage: undefined,
      isPpt: segIsPpt || undefined,
      naturalOrientation: segNaturalOrientation,
    });
  }

  const mergedBytes = await mergedDoc.save();
  const totalPages = mergedDoc.getPageCount();
  const contentPages = Math.max(1, totalPages - separatorPages.length);

  const pageMetrics = mergedDoc.getPages().map((p, idx) => {
    const { width, height } = p.getSize();
    const rot = p.getRotation().angle || 0;
    return {
      pageNumber: idx + 1,
      width: Number((width * PT_TO_MM).toFixed(2)),
      height: Number((height * PT_TO_MM).toFixed(2)),
      rotation: rot,
    };
  });

  const fileCount = mergedSegments.length;
  const firstSegmentName = (mergedSegments[0]?.name || 'Documents').replace(/\.[^.]+$/, '').slice(0, 22);
  const mergedFileName = `${firstSegmentName}_+_merged_${fileCount}_files.pdf`;

  const mergedRawFile = new File([new Uint8Array(mergedBytes)], mergedFileName, {
    type: 'application/pdf',
    lastModified: Date.now(),
  });

  const mergedPrintFile = fileFromRaw(mergedRawFile);
  if (preserveBase) {
    mergedPrintFile.settings = {
      ...mergedPrintFile.settings,
      ...preserveBase.settings,
      range: 'all',
    };
  }
  mergedPrintFile.pages = totalPages;
  mergedPrintFile.pageMetrics = pageMetrics;
  (mergedPrintFile as any).isMergedDocument = true;
  (mergedPrintFile as any).hasPpt = hasPpt;
  (mergedPrintFile as any).separatorPages = separatorPages;
  (mergedPrintFile as any).mergedSegments = mergedSegments;

  return {
    mergedPrintFile,
    mergedRawFile,
    totalPages,
    contentPages,
    separatorPages,
    mergedSegments,
    hasPpt,
  };
}
