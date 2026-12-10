import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

function safeAscii(text: string): string {
  return String(text || '')
    .replace(/\u20B9/g, 'Rs.')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ');
}

export function parseStaffPageRange(text: string, pageCount: number): number[] {
  const maxP = Math.max(1, Number(pageCount || 1));
  const t = String(text || '').trim().toLowerCase();
  if (!t || t === 'all' || t === 'custom') {
    return Array.from({ length: maxP }, (_, i) => i + 1);
  }
  if (t === 'last') return [maxP];
  if (t.startsWith('last ')) {
    const n = parseInt(t.replace('last ', ''), 10);
    if (!isNaN(n) && n > 0) {
      const start = Math.max(1, maxP - n + 1);
      return Array.from({ length: maxP - start + 1 }, (_, i) => start + i);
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
  const set = new Set<number>();
  for (const part of normalized.split(',').filter(Boolean)) {
    if (part.includes('-')) {
      const idx = part.indexOf('-');
      let start = part.slice(0, idx) === '' ? 1 : parseInt(part.slice(0, idx), 10);
      let end = part.slice(idx + 1) === '' ? maxP : parseInt(part.slice(idx + 1), 10);
      if (isNaN(start) || isNaN(end)) continue;
      if (start > end) { const tmp = start; start = end; end = tmp; }
      start = Math.max(1, start);
      end = Math.min(maxP, end);
      for (let p = start; p <= end; p++) set.add(p);
    } else {
      const p = parseInt(part, 10);
      if (!isNaN(p) && p >= 1 && p <= maxP) set.add(p);
    }
  }
  return set.size > 0 ? Array.from(set).sort((a, b) => a - b) : Array.from({ length: maxP }, (_, i) => i + 1);
}

export function resolveStaffSelectedPagesCount(specOrFile: any): number {
  if (!specOrFile || typeof specOrFile !== 'object') return 1;
  const s = specOrFile.settings && typeof specOrFile.settings === 'object' ? specOrFile.settings : specOrFile;
  const filesArr = Array.isArray(specOrFile.files) ? specOrFile.files : null;
  if (filesArr && filesArr.length > 0 && !specOrFile.isMergedDocument) {
    const sum = filesArr.reduce((acc: number, f: any) => acc + resolveStaffSelectedPagesCount(f), 0);
    if (sum > 0) return sum;
  }
  const rawRange = String(s.range ?? specOrFile.range ?? '').trim();
  const fullTotal = Math.max(
    1,
    Number(specOrFile.fullFilePages || specOrFile.totalFilePages || s.fullFilePages || specOrFile.pages || specOrFile.pageCount || specOrFile.pagesTotal || 1)
  );
  const sepList: number[] = Array.isArray(specOrFile.separatorPages)
    ? specOrFile.separatorPages
    : (Array.isArray(s.separatorPages) ? s.separatorPages : []);
  const sepSet = sepList.length > 0 ? new Set(sepList) : null;
  if (rawRange && rawRange.toLowerCase() !== 'all' && rawRange.toLowerCase() !== 'custom') {
    const parsed = parseStaffPageRange(rawRange, fullTotal);
    const filtered = sepSet ? parsed.filter((p) => !sepSet.has(p)) : parsed;
    if (filtered.length > 0) return filtered.length;
  }
  const explicit = Number(
    specOrFile.selectedPagesCount || s.selectedPagesCount || specOrFile.contentPages || s.contentPages || specOrFile.pagesTotal || s.pagesTotal || 0
  );
  if (explicit > 0) return explicit;
  const fallback = Number(specOrFile.pageCount || specOrFile.pages || 1);
  return Math.max(1, fallback - (sepSet ? sepSet.size : 0));
}

export function computeStapleSheetMetrics(job: { payload?: any; amount?: number; values?: string[]; service?: string }) {
  const pld = job.payload || {};
  const copies = Math.max(1, Number(pld.copies || 1));
  const filesArr = Array.isArray(pld.files) ? pld.files : [];
  const contentPages = Math.max(1, resolveStaffSelectedPagesCount(pld));
  const isDuplex = Boolean(pld.duplex || pld.sided === 'double' || pld.sides === 'double');
  const physicalSheets =
    Number(pld.totalSheets) || Math.ceil(contentPages / (isDuplex ? 2 : 1)) * copies;
  const sheetsPerCopy = Math.ceil(contentPages / (isDuplex ? 2 : 1));

  // Separate B&W vs Colour page counts cleanly for staff receipt
  let bwPages = 0;
  let colourPages = 0;
  if (pld.bwPagesCount !== undefined || pld.colourPagesCount !== undefined || pld.colorPagesCount !== undefined) {
    bwPages = Number(pld.bwPagesCount || 0);
    colourPages = Number(pld.colourPagesCount ?? pld.colorPagesCount ?? 0);
  } else if (Array.isArray(pld.colorPlan?.colorPages) && pld.colorPlan.colorPages.length > 0) {
    colourPages = pld.colorPlan.colorPages.length * copies;
    bwPages = Math.max(0, contentPages * copies - colourPages);
  } else if (filesArr.length > 0 && filesArr.some((f: any) => f.settings?.colorMode || f.settings?.colorPlan || f.colorMode)) {
    for (const f of filesArr) {
      const fCopies = Math.max(1, Number(f.settings?.copies || f.copies || copies || 1));
      const fPages = resolveStaffSelectedPagesCount(f);
      const mode = String(f.settings?.colorMode || f.colorMode || (job.service === 'colour' ? 'colour' : 'bw')).toLowerCase();
      if (mode === 'custom' && Array.isArray(f.settings?.colorPlan?.colorPages)) {
        const cp = f.settings.colorPlan.colorPages.length * fCopies;
        colourPages += cp;
        bwPages += Math.max(0, fPages * fCopies - cp);
      } else if (mode === 'colour' || mode === 'color' || mode === 'all' || mode === 'photo') {
        colourPages += fPages * fCopies;
      } else {
        bwPages += fPages * fCopies;
      }
    }
  } else if (job.service === 'colour' || job.service === 'photos' || job.service === 'passport' || pld.colorMode === 'colour' || pld.colorMode === 'all') {
    colourPages = contentPages * copies;
    bwPages = 0;
  } else {
    bwPages = contentPages * copies;
    colourPages = 0;
  }

  return {
    copies,
    rawTotalPages: contentPages,
    contentPages,
    bwPages,
    colourPages,
    sepCount: 0,
    isDuplex,
    physicalSheets,
    sheetsPerCopy,
    segments: Array.isArray(pld.mergedSegments) ? pld.mergedSegments : [],
    files: filesArr,
  };
}

export async function downloadStaffReceiptPdf(job: {
  order: number;
  pickup_code: string;
  uploaded: string;
  amount: number;
  payment: string;
  service: string;
  values: string[];
  payload?: any;
}) {
  const metrics = computeStapleSheetMetrics(job);
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);

  // Strict centered A4 receipt page geometry (595.28 x 841.89 pt)
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const frameInset = 28;
  const marginX = frameInset + 24;
  const contentWidth = pageWidth - marginX * 2;

  const createA4FramedPage = () => {
    const p = doc.addPage([pageWidth, pageHeight]);
    p.drawRectangle({
      x: frameInset,
      y: frameInset,
      width: pageWidth - frameInset * 2,
      height: pageHeight - frameInset * 2,
      borderColor: rgb(0.78, 0.82, 0.88),
      borderWidth: 1,
    });
    return p;
  };

  let page = createA4FramedPage();
  let y = pageHeight - frameInset - 32;

  // Header
  page.drawText('PrintBK COUNTER STAFF RECEIPT', {
    x: marginX,
    y,
    size: 16,
    font: bold,
    color: rgb(0.05, 0.09, 0.16),
  });
  y -= 20;
  page.drawText(safeAscii(`Order #${job.order}   |   Pickup Code: ${job.pickup_code || '----'}`), {
    x: marginX,
    y,
    size: 12,
    font: bold,
    color: rgb(0.12, 0.25, 0.68),
  });
  y -= 18;
  page.drawText(
    safeAscii(`Time: ${job.uploaded || 'Now'}   |   Service: ${job.service.toUpperCase()}   |   Total: Rs.${Number(job.amount || 0).toFixed(2)}`),
    { x: marginX, y, size: 9.5, font: regular, color: rgb(0.35, 0.4, 0.48) }
  );
  y -= 14;
  page.drawLine({
    start: { x: marginX, y },
    end: { x: pageWidth - marginX, y },
    thickness: 1,
    color: rgb(0.82, 0.85, 0.9),
  });
  y -= 24;

  // Highlighted Stapling Box + Separate B&W / Colour Page Count Summary
  page.drawRectangle({
    x: marginX,
    y: y - 54,
    width: contentWidth,
    height: 68,
    color: rgb(0.92, 0.99, 0.95),
    borderColor: rgb(0.06, 0.55, 0.35),
    borderWidth: 1.5,
  });
  page.drawText(
    safeAscii(`STAPLE GUIDANCE: ${metrics.physicalSheets} SHEET${metrics.physicalSheets !== 1 ? 'S' : ''} TOTAL`),
    { x: marginX + 14, y: y - 4, size: 12.5, font: bold, color: rgb(0.03, 0.38, 0.24) }
  );
  page.drawText(
    safeAscii(
      `B&W: ${metrics.bwPages} page(s)   |   Colour: ${metrics.colourPages} page(s)   |   Total Content: ${metrics.contentPages} page(s)`
    ),
    { x: marginX + 14, y: y - 24, size: 10, font: bold, color: rgb(0.06, 0.25, 0.48) }
  );
  page.drawText(
    safeAscii(
      `${metrics.isDuplex ? '2-2 Double-sided' : '1-1 Single-sided'}   ·   ${metrics.copies} cop${metrics.copies > 1 ? 'ies' : 'y'}`
    ),
    { x: marginX + 14, y: y - 42, size: 9, font: regular, color: rgb(0.06, 0.42, 0.28) }
  );
  y -= 78;

  page.drawText('DOCUMENT BREAKDOWN & PAGE COUNTS TO STAPLE', {
    x: marginX,
    y,
    size: 10,
    font: bold,
    color: rgb(0.3, 0.36, 0.45),
  });
  y -= 18;

  const ensureSpace = (needed: number) => {
    if (y - needed < frameInset + 36) {
      page = createA4FramedPage();
      y = pageHeight - frameInset - 32;
    }
  };

  if (metrics.segments.length > 0) {
    for (let i = 0; i < metrics.segments.length; i++) {
      ensureSpace(36);
      const seg = metrics.segments[i];
      const segPages = Number(seg.contentPages || 1);
      const segSheets = Math.ceil(segPages / (metrics.isDuplex ? 2 : 1)) * metrics.copies;
      const segMode = String(seg.colorMode || job.service || 'bw').toLowerCase();
      const segBw = segMode === 'bw' ? segPages * metrics.copies : 0;
      const segClr = (segMode === 'colour' || segMode === 'color') ? segPages * metrics.copies : 0;
      page.drawText(
        safeAscii(`${i + 1}. ${String(seg.name || 'Document').slice(0, 56)} (p.${seg.startPage}-${seg.endPage})`),
        { x: marginX, y, size: 10, font: bold, color: rgb(0.08, 0.1, 0.14) }
      );
      y -= 14;
      page.drawText(
        safeAscii(`   B&W: ${segBw} pg · Colour: ${segClr} pg · ${segPages} page(s) -> Staple ${segSheets} sheet(s)`),
        { x: marginX, y, size: 9, font: regular, color: rgb(0.35, 0.4, 0.48) }
      );
      y -= 18;
    }
  } else if (metrics.files.length > 0) {
    for (let i = 0; i < metrics.files.length; i++) {
      ensureSpace(36);
      const f = metrics.files[i];
      const fPages = resolveStaffSelectedPagesCount(f);
      const fCopies = Number(f.settings?.copies || f.copies || metrics.copies || 1);
      const fDuplex = (f.settings?.sided || f.sided) === 'double' || metrics.isDuplex;
      const fSheets = Number(f.settings?.totalSheets || f.totalSheets) || Math.ceil(fPages / (fDuplex ? 2 : 1)) * fCopies;
      const fMode = String(f.settings?.colorMode || f.colorMode || (job.service === 'colour' ? 'colour' : 'bw')).toLowerCase();
      let fBw = fPages * fCopies;
      let fClr = 0;
      if (fMode === 'custom' && Array.isArray(f.settings?.colorPlan?.colorPages)) {
        fClr = f.settings.colorPlan.colorPages.length * fCopies;
        fBw = Math.max(0, fPages * fCopies - fClr);
      } else if (fMode === 'colour' || fMode === 'color' || fMode === 'all' || fMode === 'photo') {
        fClr = fPages * fCopies;
        fBw = 0;
      }
      page.drawText(
        safeAscii(`${i + 1}. ${String(f.name || f.originalFilename || 'Document').slice(0, 58)}`),
        { x: marginX, y, size: 10, font: bold, color: rgb(0.08, 0.1, 0.14) }
      );
      y -= 14;
      page.drawText(
        safeAscii(`   B&W: ${fBw} pg · Colour: ${fClr} pg · ${fDuplex ? '2-2' : '1-1'} · x${fCopies} -> Staple ${fSheets} sheet(s)`),
        { x: marginX, y, size: 9, font: regular, color: rgb(0.35, 0.4, 0.48) }
      );
      y -= 18;
    }
  } else {
    const fileTitle = job.values?.[1] || job.payload?.originalFilename || 'Document';
    page.drawText(safeAscii(`1. ${String(fileTitle).slice(0, 62)}`), {
      x: marginX,
      y,
      size: 10,
      font: bold,
      color: rgb(0.08, 0.1, 0.14),
    });
    y -= 14;
    page.drawText(
      safeAscii(
        `   B&W: ${metrics.bwPages} pg · Colour: ${metrics.colourPages} pg · ${metrics.isDuplex ? '2-2' : '1-1'} · ${metrics.copies} cop${metrics.copies > 1 ? 'ies' : 'y'} -> Staple ${metrics.physicalSheets} sheet(s)`
      ),
      { x: marginX, y, size: 9, font: regular, color: rgb(0.35, 0.4, 0.48) }
    );
    y -= 20;
  }

  ensureSpace(40);
  y -= 10;
  page.drawLine({
    start: { x: marginX, y },
    end: { x: pageWidth - marginX, y },
    thickness: 0.75,
    color: rgb(0.85, 0.88, 0.92),
  });
  y -= 18;
  page.drawText(
    safeAscii(`Payment: ${job.payment.toUpperCase()}   |   Amount: Rs.${Number(job.amount || 0).toFixed(2)}   |   B&W: ${metrics.bwPages} pg   |   Colour: ${metrics.colourPages} pg`),
    { x: marginX, y, size: 9.5, font: bold, color: rgb(0.1, 0.12, 0.16) }
  );

  const bytes = await doc.save();
  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `PrintBK_Receipt_#${job.order}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * Downloads the FULL uploaded report document(s) for a report order cleanly without opening blank popups.
 * When multiple report PDF/image files exist in the same order, bundles them full-resolution into one PDF download,
 * preserving every page intact.
 */
export async function downloadFullReportsForJob(
  job: { order: number; payload?: any; cloudId?: string },
  staffToken: string | null
): Promise<number> {
  const pld = job.payload || {};
  const filesList: Array<{ cloudId?: string; fileId?: string; name?: string }> = [];
  if (Array.isArray(pld.files) && pld.files.length > 0) {
    filesList.push(...pld.files);
  } else if (Array.isArray(pld.fileRefs) && pld.fileRefs.length > 0) {
    pld.fileRefs.forEach((cid: string, idx: number) => filesList.push({ cloudId: cid, name: `Report_${idx + 1}.pdf` }));
  } else if (job.cloudId || pld.cloudId) {
    filesList.push({ cloudId: job.cloudId || pld.cloudId, name: pld.originalFilename || `Report_#${job.order}.pdf` });
  }

  const seen = new Set<string>();
  const uniqueEntries = filesList.filter((f) => {
    const cid = f.cloudId || f.fileId;
    if (!cid || seen.has(cid)) return false;
    seen.add(cid);
    return true;
  });

  if (uniqueEntries.length === 0) {
    throw new Error('No downloadable report file reference found for this order.');
  }

  const headers: Record<string, string> = {};
  if (staffToken) {
    headers['X-Staff-Device-Token'] = staffToken;
    headers['X-Staff-Token'] = staffToken;
  }

  const fetched = await Promise.all(
    uniqueEntries.map(async (entry) => {
      const cid = entry.cloudId || entry.fileId!;
      const res = await fetch(`/server/api/files/${cid}`, { headers });
      if (!res.ok) throw new Error(`Failed to fetch report "${entry.name || cid}" (${res.status})`);
      const ab = await res.arrayBuffer();
      const bytes = new Uint8Array(ab);
      const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
      const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
      const isJpg = bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
      return {
        name: entry.name || `Report_${cid}.pdf`,
        bytes,
        isPdf,
        isPng,
        isJpg,
        mime: res.headers.get('content-type') || 'application/octet-stream',
      };
    })
  );

  // If 1 file: download verbatim full file immediately
  if (fetched.length === 1) {
    const f = fetched[0];
    const mime = f.isPdf ? 'application/pdf' : f.isPng ? 'image/png' : f.isJpg ? 'image/jpeg' : f.mime;
    const blob = new Blob([new Uint8Array(f.bytes)], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name || `PrintBK_Report_#${job.order}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return 1;
  }

  // Multiple report files: bundle all PDFs/Images into ONE full multi-page PDF if possible, else download individually
  const bundled = await PDFDocument.create();
  let addedAny = false;
  for (const f of fetched) {
    if (f.isPdf) {
      const srcDoc = await PDFDocument.load(f.bytes, { ignoreEncryption: true });
      const copied = await bundled.copyPages(srcDoc, srcDoc.getPageIndices());
      copied.forEach((p) => bundled.addPage(p));
      addedAny = true;
    } else if (f.isPng || f.isJpg) {
      const img = f.isPng ? await bundled.embedPng(f.bytes) : await bundled.embedJpg(f.bytes);
      const page = bundled.addPage([595.28, 841.89]);
      const scale = Math.min(555 / img.width, 800 / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      page.drawImage(img, { x: (595.28 - w) / 2, y: (841.89 - h) / 2, width: w, height: h });
      addedAny = true;
    } else {
      const blob = new Blob([new Uint8Array(f.bytes)], { type: f.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }
  }

  if (addedAny) {
    const outBytes = await bundled.save();
    const blob = new Blob([new Uint8Array(outBytes)], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PrintBK_Reports_#${job.order}_${fetched.length}_files.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  return fetched.length;
}
