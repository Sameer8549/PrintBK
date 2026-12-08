import { PDFDocument, degrees, rgb, StandardFonts } from 'pdf-lib';

export interface LayoutOptions {
  copies?: number;
  colorMode?: 'bw' | 'colour' | 'color' | 'auto' | 'custom';
  colourMode?: string;
  colorPlan?: {
    mode?: string;
    colorPages?: number[];
  };
  colourPagesCount?: number;
  kind?: string;
  sided?: 'single' | 'double';
  sides?: 'single' | 'double';
  paper?: 'A4' | 'A3' | 'Legal';
  orientation?: 'portrait' | 'landscape' | 'auto';
  range?: string;
  pageRotations?: Record<string, number>;
  nUp?: number;
  layout?: 'standard' | 'handout' | 'booklet';
  duplexEdge?: 'long' | 'short';
  separatorPages?: number[];
  mergedSegments?: Array<{ name?: string; startPage: number; endPage: number }>;
}

export interface PrintPart {
  role: 'bw' | 'colour' | 'both' | 'photo';
  duplex?: 'simplex' | 'duplexlong' | 'duplexshort';
  copies?: number;
  pdfBytes: Uint8Array;
  pageCount: number;
  pagesList: number[];
  combineNote?: string;
}

export interface ProcessedJobResult {
  parts: PrintPart[];
  totalPages: number;
}

export function parsePageRange(rangeStr: string, maxPages: number): number[] {
  const t = String(rangeStr || '').trim().toLowerCase();
  if (!t || t === 'all' || t === 'custom') {
    return Array.from({ length: maxPages }, (_, i) => i + 1);
  }
  if (t === 'last') {
    return [maxPages];
  }
  if (t.startsWith('last ')) {
    const num = parseInt(t.replace('last ', ''), 10);
    if (!isNaN(num) && num > 0) {
      const start = Math.max(1, maxPages - num + 1);
      return Array.from({ length: maxPages - start + 1 }, (_, i) => start + i);
    }
  }

  const normalized = t
    .replace(/pages?/g, '')
    .replace(/ and /g, ',')
    .replace(/ to /g, '-')
    .replace(/–/g, '-')
    .replace(/\.\./g, '-')
    .replace(/;/g, ',')
    .replace(/\s+/g, '');

  const selected = new Set<number>();
  const tokens = normalized.split(',').map(tok => tok.trim()).filter(Boolean);

  for (const token of tokens) {
    if (token.includes('-')) {
      const idx = token.indexOf('-');
      const startStr = token.slice(0, idx);
      const endStr = token.slice(idx + 1);
      let start = startStr === '' ? 1 : parseInt(startStr, 10);
      let end = endStr === '' ? maxPages : parseInt(endStr, 10);
      if (isNaN(start) || isNaN(end)) continue;
      if (start > end) {
        const tmp = start;
        start = end;
        end = tmp;
      }
      start = Math.max(1, start);
      end = Math.min(maxPages, end);
      for (let p = start; p <= end; p++) {
        selected.add(p);
      }
    } else {
      const p = parseInt(token, 10);
      if (!isNaN(p) && p >= 1 && p <= maxPages) {
        selected.add(p);
      }
    }
  }

  return selected.size > 0
    ? Array.from(selected).sort((a, b) => a - b)
    : Array.from({ length: maxPages }, (_, i) => i + 1);
}

export async function processDocumentLayout(
  pdfBuffer: Buffer | Uint8Array,
  options: LayoutOptions = {},
  mixedColourMode: 'split' | 'colour' = 'split',
  orderContext?: { orderNumber?: number | string; pickupCode?: string }
): Promise<ProcessedJobResult> {
  const sourceDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const originalPageCount = sourceDoc.getPageCount();

  // 1. Filter pages by range
  const activePageNumbers = parsePageRange(options.range || 'all', originalPageCount);

  // If multiple merged documents exist (without requiring separator sheets), split them per segment
  // so each file prints as its own isolated StartDoc/EndDoc spool job and never bleeds onto the previous file's back side.
  const rawSegments = Array.isArray(options.mergedSegments) && options.mergedSegments.length > 1
    ? options.mergedSegments
    : null;
  if (rawSegments) {
    const segmentGroups: number[][] = [];
    const assigned = new Set<number>();
    for (const seg of rawSegments) {
      const start = Number(seg.startPage || 0);
      const end = Number(seg.endPage || 0);
      const segPages = activePageNumbers.filter(p => p >= start && p <= end && !assigned.has(p));
      if (segPages.length > 0) {
        segPages.forEach(p => assigned.add(p));
        segmentGroups.push(segPages);
      }
    }
    const leftover = activePageNumbers.filter(p => !assigned.has(p));
    if (leftover.length > 0) {
      segmentGroups.push(leftover);
    }
    if (segmentGroups.length > 1) {
      const allParts: PrintPart[] = [];
      let totalPages = 0;
      for (const segPages of segmentGroups) {
        const segRes = await processPageSubset(sourceDoc, pdfBuffer, segPages, originalPageCount, options, mixedColourMode, orderContext);
        allParts.push(...segRes.parts);
        totalPages += segRes.totalPages;
      }
      return { parts: allParts, totalPages };
    }
  }

  return processPageSubset(sourceDoc, pdfBuffer, activePageNumbers, originalPageCount, options, mixedColourMode, orderContext);
}

async function processPageSubset(
  sourceDoc: PDFDocument,
  pdfBuffer: Buffer | Uint8Array,
  activePageNumbers: number[],
  originalPageCount: number,
  options: LayoutOptions,
  mixedColourMode: 'split' | 'colour',
  orderContext?: { orderNumber?: number | string; pickupCode?: string }
): Promise<ProcessedJobResult> {
  const optPaperLower = String(options.paper || '').toLowerCase();
  const isExplicitA4Option = optPaperLower === 'a4' && String((options as any).photoSize || '').toLowerCase() !== 'passport';
  const isPhoto4x6Target = !isExplicitA4Option && (
    optPaperLower === '4x6' ||
    String((options as any).photoLayout || '').toLowerCase().includes('passport') ||
    String((options as any).photoSize || '').toLowerCase() === 'passport' ||
    String((options as any).photoSize || '').toLowerCase() === '4x6'
  );
  const effectiveSidesPre = options.sided || options.sides || 'single';
  const colorModePre = String(options.colorMode || options.colorPlan?.mode || options.colourMode || '').toLowerCase();
  const isCustomColourPre = colorModePre === 'custom' && (options.colorPlan?.colorPages?.length || 0) > 0;
  const hasRotations = Boolean(options.pageRotations && Object.values(options.pageRotations).some(v => Number(v || 0) !== 0));
  const isFullRange = activePageNumbers.length === originalPageCount && activePageNumbers.every((n, idx) => n === idx + 1);
  const needsOrientationForce = options.orientation === 'portrait' || options.orientation === 'landscape';
  const needsDuplexPadPre = effectiveSidesPre === 'double' && originalPageCount % 2 !== 0;

  // Lightning Fast-Path: for uniform single-PDF docs (including large multi-MB PDFs),
  // skip heavy PDFDocument.create() + copyPages() + save() serialization completely!
  if (
    isFullRange &&
    !isPhoto4x6Target &&
    !isCustomColourPre &&
    !hasRotations &&
    !needsOrientationForce &&
    !needsDuplexPadPre &&
    (!options.nUp || options.nUp <= 1) &&
    (!options.layout || options.layout === 'standard')
  ) {
    const isPhotoItemFast = options.kind === 'photo';
    const isColourFast =
      isPhotoItemFast ||
      options.kind === 'document_colour' ||
      colorModePre === 'colour' ||
      colorModePre === 'color' ||
      colorModePre === 'all' ||
      (colorModePre !== 'bw' && Number(options.colourPagesCount || 0) > 0);
    const duplexFast: 'simplex' | 'duplexlong' | 'duplexshort' =
      effectiveSidesPre === 'double'
        ? (options.duplexEdge === 'short' ? 'duplexshort' : 'duplexlong')
        : 'simplex';
    return {
      parts: [{
        role: isPhotoItemFast ? 'photo' : (isColourFast ? 'colour' : 'bw'),
        duplex: duplexFast,
        copies: Math.max(1, Math.floor(Number(options.copies || 1))),
        pdfBytes: pdfBuffer instanceof Uint8Array ? pdfBuffer : new Uint8Array(pdfBuffer),
        pageCount: originalPageCount,
        pagesList: activePageNumbers
      }],
      totalPages: originalPageCount
    };
  }

  // 2. Build target document with rotations, upright portrait/landscape orientation placement, and duplex separator parity
  const processedDoc = await PDFDocument.create();
  const separatorSet = new Set<number>(options.separatorPages || []);
  const copiedPages = await processedDoc.copyPages(
    sourceDoc,
    activePageNumbers.map(p => p - 1)
  );

  for (let i = 0; i < copiedPages.length; i++) {
    const page = copiedPages[i];
    const pageNum = activePageNumbers[i];

    // Apply explicit page rotations if provided
    if (options.pageRotations && options.pageRotations[String(pageNum)]) {
      const rot = options.pageRotations[String(pageNum)] || 0;
      page.setRotation(degrees((page.getRotation().angle + rot) % 360));
    }

    const { width, height } = page.getSize();
    const effRot = ((page.getRotation().angle % 360) + 360) % 360;
    const isSwapped = effRot === 90 || effRot === 270;
    const effW = isSwapped ? height : width;
    const effH = isSwapped ? width : height;

    const optPaperLower = String(options.paper || '').toLowerCase();
    const isExplicitA4Option = optPaperLower === 'a4' && String((options as any).photoSize || '').toLowerCase() !== 'passport';
    const isPhoto4x6Target = !isExplicitA4Option && (
      optPaperLower === '4x6' ||
      String((options as any).photoLayout || '').toLowerCase().includes('passport') ||
      String((options as any).photoSize || '').toLowerCase() === 'passport' ||
      String((options as any).photoSize || '').toLowerCase() === '4x6'
    );

    if (isPhoto4x6Target) {
      // Strictly enforce 4x6 inch (10x15 cm: 288x432 pt portrait / 432x288 pt landscape) — NEVER A4!
      const isPassport = String((options as any).photoLayout || '').toLowerCase().includes('passport') || String((options as any).photoSize || '').toLowerCase() === 'passport';
      const targetLand = isPassport ? true : effW > effH;
      const targetW = targetLand ? 432 : 288;
      const targetH = targetLand ? 288 : 432;
      const already4x6 = Math.abs(effW - targetW) <= 8 && Math.abs(effH - targetH) <= 8 && effRot === 0;
      if (already4x6) {
        processedDoc.addPage(page);
      } else {
        const embedded = await processedDoc.embedPage(page);
        const scale = Math.min(targetW / embedded.width, targetH / embedded.height);
        const drawW = embedded.width * scale;
        const drawH = embedded.height * scale;
        const outPage = processedDoc.addPage([targetW, targetH]);
        outPage.drawPage(embedded, {
          x: (targetW - drawW) / 2,
          y: (targetH - drawH) / 2,
          width: drawW,
          height: drawH,
        });
      }
    } else if (options.orientation === 'portrait' && effW > effH) {
      const targetW = 595.28;
      const targetH = 841.89;
      const margin = 18;
      const embedded = await processedDoc.embedPage(page);
      const scale = Math.min((targetW - margin * 2) / embedded.width, (targetH - margin * 2) / embedded.height);
      const drawW = embedded.width * scale;
      const drawH = embedded.height * scale;
      const outPage = processedDoc.addPage([targetW, targetH]);
      outPage.drawPage(embedded, {
        x: (targetW - drawW) / 2,
        y: (targetH - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    } else if (options.orientation === 'landscape' && effW < effH) {
      const targetW = 841.89;
      const targetH = 595.28;
      const margin = 18;
      const embedded = await processedDoc.embedPage(page);
      const scale = Math.min((targetW - margin * 2) / embedded.width, (targetH - margin * 2) / embedded.height);
      const drawW = embedded.width * scale;
      const drawH = embedded.height * scale;
      const outPage = processedDoc.addPage([targetW, targetH]);
      outPage.drawPage(embedded, {
        x: (targetW - drawW) / 2,
        y: (targetH - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    } else {
      processedDoc.addPage(page);
    }
  }

  const finalPageCount = processedDoc.getPageCount();

  const effectiveSides = options.sided || options.sides || 'single';
  const effectiveDuplex: 'simplex' | 'duplexlong' | 'duplexshort' =
    effectiveSides === 'double'
      ? (options.duplexEdge === 'short' ? 'duplexshort' : 'duplexlong')
      : 'simplex';
  const requestedCopies = Math.max(1, Math.floor(Number(options.copies || 1)));

  const colorModeStr = String(options.colorMode || options.colorPlan?.mode || options.colourMode || '').toLowerCase();
  const isCustomColour = colorModeStr === 'custom' && (options.colorPlan?.colorPages?.length || 0) > 0;
  const colorPagesSet = new Set<number>(options.colorPlan?.colorPages || []);

  if (isCustomColour && colorPagesSet.size > 0) {
    if (mixedColourMode === 'split') {
      // Split into two distinct PDF documents
      const colourIndices: number[] = [];
      const bwIndices: number[] = [];
      const colourPageNums: number[] = [];
      const bwPageNums: number[] = [];

      for (let i = 0; i < activePageNumbers.length; i++) {
        const pageNum = activePageNumbers[i];
        if (colorPagesSet.has(pageNum)) {
          colourIndices.push(i);
          colourPageNums.push(pageNum);
        } else {
          bwIndices.push(i);
          bwPageNums.push(pageNum);
        }
      }

      const parts: PrintPart[] = [];

      if (colourIndices.length > 0) {
        const colourDoc = await PDFDocument.create();
        if (orderContext?.orderNumber) colourDoc.setTitle(`Order #${orderContext.orderNumber}`);
        const colourPages = await colourDoc.copyPages(processedDoc, colourIndices);
        colourPages.forEach(p => colourDoc.addPage(p));

        // Duplex sheet boundary padding: ensure colour portion finishes on a complete physical sheet
        if (effectiveSides === 'double' && colourDoc.getPageCount() % 2 !== 0) {
          const lastP = colourDoc.getPage(colourDoc.getPageCount() - 1);
          const { width, height } = lastP.getSize();
          colourDoc.addPage([width, height]);
        }

        const bytes = await colourDoc.save();
        parts.push({
          role: 'colour',
          duplex: effectiveDuplex,
          copies: requestedCopies,
          pdfBytes: bytes,
          pageCount: colourIndices.length,
          pagesList: colourPageNums,
          combineNote: `Colour: ${colourPageNums.length} page(s)`
        });
      }

      if (bwIndices.length > 0) {
        const bwDoc = await PDFDocument.create();
        if (orderContext?.orderNumber) bwDoc.setTitle(`Order #${orderContext.orderNumber}`);
        const bwPages = await bwDoc.copyPages(processedDoc, bwIndices);
        bwPages.forEach(p => bwDoc.addPage(p));

        // Duplex sheet boundary padding: ensure B&W portion finishes on a complete physical sheet
        if (effectiveSides === 'double' && bwDoc.getPageCount() % 2 !== 0) {
          const lastP = bwDoc.getPage(bwDoc.getPageCount() - 1);
          const { width, height } = lastP.getSize();
          bwDoc.addPage([width, height]);
        }

        const bytes = await bwDoc.save();
        parts.push({
          role: 'bw',
          duplex: effectiveDuplex,
          copies: requestedCopies,
          pdfBytes: bytes,
          pageCount: bwIndices.length,
          pagesList: bwPageNums,
          combineNote: `B&W: ${bwPageNums.length} page(s)`
        });
      }

      return {
        parts,
        totalPages: finalPageCount
      };
    } else {
      // Mixed mode: Send everything to colour printer
      if (effectiveSides === 'double' && processedDoc.getPageCount() % 2 !== 0) {
        const lastP = processedDoc.getPage(processedDoc.getPageCount() - 1);
        const { width, height } = lastP.getSize();
        processedDoc.addPage([width, height]);
      }
      const bytes = await processedDoc.save();
      return {
        parts: [{
          role: 'colour',
          duplex: effectiveDuplex,
          copies: requestedCopies,
          pdfBytes: bytes,
          pageCount: finalPageCount,
          pagesList: activePageNumbers
        }],
        totalPages: finalPageCount
      };
    }
  }

  // Uniform document (Photo Sheet, All Colour, or All B&W)
  const isPhotoItem = options.kind === 'photo';
  const isColour =
    isPhotoItem ||
    options.kind === 'document_colour' ||
    colorModeStr === 'colour' ||
    colorModeStr === 'color' ||
    colorModeStr === 'all' ||
    (colorModeStr !== 'bw' && Number(options.colourPagesCount || 0) > 0);

  // Duplex sheet boundary padding: ensure uniform document finishes on a complete physical sheet
  // so any subsequent document in a batch or multi-copy spool NEVER prints on the same sheet
  if (effectiveSides === 'double' && processedDoc.getPageCount() % 2 !== 0) {
    const lastP = processedDoc.getPage(processedDoc.getPageCount() - 1);
    const { width, height } = lastP.getSize();
    processedDoc.addPage([width, height]);
  }

  const bytes = await processedDoc.save();

  return {
    parts: [{
      role: isPhotoItem ? 'photo' : (isColour ? 'colour' : 'bw'),
      duplex: effectiveDuplex,
      copies: requestedCopies,
      pdfBytes: bytes,
      pageCount: finalPageCount,
      pagesList: activePageNumbers
    }],
    totalPages: finalPageCount
  };
}

/**
 * Expands multi-copy PDF parts into duplicated physical pages (guaranteeing exact copies even when
 * Windows printer drivers ignore SumatraPDF -print-settings Nx) and merges B&W parts sharing the same
 * duplex mode into a single sheet-boundary-safe PDF spool so consecutive files never land on the same page/sheet.
 */
export async function expandAndMergePdfParts(
  parts: PrintPart[],
  maxExpandedPages = 300,
  options?: { insertSeparatorBetweenParts?: boolean }
): Promise<PrintPart[]> {
  if (!parts || parts.length === 0) return [];

  // 1. Expand copies in PDF bytes when safe within maxExpandedPages
  const expanded: PrintPart[] = [];
  for (const part of parts) {
    const copies = Math.max(1, Math.floor(Number(part.copies || 1)));
    const duplex = part.duplex || 'simplex';

    if (copies <= 1) {
      expanded.push({ ...part, duplex, copies: 1 });
      continue;
    }

    const srcDoc = await PDFDocument.load(part.pdfBytes);
    const baseCount = srcDoc.getPageCount();
    if (baseCount === 0 || baseCount * copies > maxExpandedPages) {
      expanded.push({ ...part, duplex, copies });
      continue;
    }

    const needPad = duplex !== 'simplex' && baseCount % 2 !== 0;
    const outDoc = await PDFDocument.create();
    const indices = srcDoc.getPageIndices();

    for (let c = 0; c < copies; c++) {
      const copied = await outDoc.copyPages(srcDoc, indices);
      copied.forEach(p => outDoc.addPage(p));
      if (needPad) {
        const lastP = outDoc.getPage(outDoc.getPageCount() - 1);
        const { width, height } = lastP.getSize();
        outDoc.addPage([width, height]);
      }
    }

    const expandedBytes = await outDoc.save();
    expanded.push({
      ...part,
      duplex,
      copies: 1,
      pdfBytes: expandedBytes,
      pageCount: outDoc.getPageCount(),
    });
  }

  // 2. Keep each distinct file/segment/role as its own isolated StartDoc/EndDoc spool part.
  // Never merge separate files or copies back into a single PDF without user separators:
  // hardware EndDoc ejects each file's final sheet cleanly so consecutive 2-2 or 1-1 files
  // never print onto the previous file's sheet back or N-up grid.
  return expanded;
}
