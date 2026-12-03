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

  // 2. Build target document with rotations, upright portrait/landscape orientation placement, and duplex separator parity
  const processedDoc = await PDFDocument.create();
  const separatorSet = new Set<number>(options.separatorPages || []);
  const effectiveSidesPre = options.sided || options.sides || 'single';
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

    // Preserve upright content fitted inside chosen orientation (ideal for PPT portrait/landscape toggle)
    if (options.orientation === 'portrait' && effW > effH) {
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

    // Back-to-Back separator boundary: if this blank separator landed on a FRONT sheet side (odd total now)
    // and more pages follow, add 1 blank pad page on the BACK so the NEXT file NEVER prints on the back of the separator!
    if (effectiveSidesPre === 'double' && separatorSet.has(pageNum) && i < copiedPages.length - 1) {
      if (processedDoc.getPageCount() % 2 !== 0) {
        const lastP = processedDoc.getPage(processedDoc.getPageCount() - 1);
        const { width: lpW, height: lpH } = lastP.getSize();
        processedDoc.addPage([lpW, lpH]);
      }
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
          combineNote: `Colour portion: ${colourPageNums.length} page(s) [${colourPageNums.join(', ')}]`
        });
      }

      if (bwIndices.length > 0) {
        const bwDoc = await PDFDocument.create();
        const bwPages = await bwDoc.copyPages(processedDoc, bwIndices);
        bwPages.forEach(p => bwDoc.addPage(p));

        // Insert combine instructions slip at the beginning if both parts exist
        if (colourIndices.length > 0) {
          const slipPage = bwDoc.insertPage(0, [595.28, 841.89]); // A4
          const font = await bwDoc.embedFont(StandardFonts.HelveticaBold);
          const regularFont = await bwDoc.embedFont(StandardFonts.Helvetica);

          slipPage.drawText('PRINTBK COMBINE SLIP', { x: 50, y: 780, size: 24, font, color: rgb(0, 0, 0) });
          slipPage.drawText(`Order: #${orderContext?.orderNumber || '----'} (Pickup: ${orderContext?.pickupCode || '----'})`, { x: 50, y: 740, size: 16, font: regularFont });
          slipPage.drawText(`This document was split for economical counter printing:`, { x: 50, y: 710, size: 14, font: regularFont });
          slipPage.drawText(`- B&W Pages: ${bwPageNums.length} page(s) on B&W Printer`, { x: 70, y: 685, size: 14, font: regularFont });
          slipPage.drawText(`- Colour Pages: ${colourPageNums.length} page(s) on Colour Printer [pages: ${colourPageNums.join(', ')}]`, { x: 70, y: 660, size: 14, font: regularFont });
          slipPage.drawText(`- Total Pages: ${finalPageCount} page(s) | Staple Reference: ${Math.ceil(finalPageCount / (effectiveSides === 'double' ? 2 : 1))} sheet(s)`, { x: 70, y: 635, size: 14, font });
          slipPage.drawText(`Please combine these two batches before stapling/binding.`, { x: 50, y: 600, size: 14, font: regularFont });

          // If printing duplex, pad the combine slip so student's real content starts on Sheet 2 Front
          if (effectiveSides === 'double') {
            bwDoc.insertPage(1, [595.28, 841.89]);
          }
        }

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
          combineNote: `B&W portion: ${bwPageNums.length} page(s) [combine with colour pages: ${colourPageNums.join(', ')}]`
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

  // 2. Merge B&W parts and Colour parts SEPARATELY per role + duplex mode when copies === 1
  // Guaranteeing all B&W files/pages print together on the B&W printer and all Colour files/pages print together on the Colour printer,
  // with 2-2 sheet boundary padding so no file ever prints onto a previous file's sheet back.
  const result: PrintPart[] = [];
  const roleBuckets = new Map<string, PrintPart[]>();

  for (const part of expanded) {
    if ((part.role === 'bw' || part.role === 'colour') && (part.copies || 1) === 1) {
      const key = `${part.role}::${part.duplex || 'simplex'}`;
      const arr = roleBuckets.get(key) || [];
      arr.push(part);
      roleBuckets.set(key, arr);
    } else {
      result.push(part);
    }
  }

  for (const [bucketKey, bucket] of roleBuckets.entries()) {
    const [role, duplex] = bucketKey.split('::') as [PrintPart['role'], string];
    if (bucket.length === 1) {
      result.push(bucket[0]);
      continue;
    }

    const mergedDoc = await PDFDocument.create();
    const mergedPagesList: number[] = [];
    const notes: string[] = [];

    for (let idx = 0; idx < bucket.length; idx++) {
      const part = bucket[idx];
      const doc = await PDFDocument.load(part.pdfBytes);
      const copied = await mergedDoc.copyPages(doc, doc.getPageIndices());
      copied.forEach(p => mergedDoc.addPage(p));

      // For separate-setting reports merged on counter, insert a clean blank separator page between distinct report parts
      if (options?.insertSeparatorBetweenParts && idx < bucket.length - 1 && mergedDoc.getPageCount() > 0) {
        const lastP = mergedDoc.getPage(mergedDoc.getPageCount() - 1);
        const { width, height } = lastP.getSize();
        mergedDoc.addPage([width, height]);
      }

      if (duplex !== 'simplex' && mergedDoc.getPageCount() % 2 !== 0) {
        const lastP = mergedDoc.getPage(mergedDoc.getPageCount() - 1);
        const { width, height } = lastP.getSize();
        mergedDoc.addPage([width, height]);
      }
      if (Array.isArray(part.pagesList)) mergedPagesList.push(...part.pagesList);
      if (part.combineNote) notes.push(part.combineNote);
    }

    const mergedBytes = await mergedDoc.save();
    result.push({
      role,
      duplex: duplex as PrintPart['duplex'],
      copies: 1,
      pdfBytes: mergedBytes,
      pageCount: mergedDoc.getPageCount(),
      pagesList: mergedPagesList,
      combineNote: notes.length > 0 ? notes.join(' | ') : `Merged ${bucket.length} ${role === 'colour' ? 'Colour' : 'B&W'} files`
    });
  }

  return result;
}
