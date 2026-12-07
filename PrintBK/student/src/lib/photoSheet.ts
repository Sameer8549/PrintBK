/**
 * Multi-page 300 DPI Photo Sheet & PDF Generator (4×6 Default & A4).
 * Supports Passport 4×2 (per-row / 4+4 mixed photos), 1 Photo, Multi-Page, 2-Split, 4-Grid, Custom Grid,
 * Fit/Fill/Stretch, Rotate, Direct Pan/Crop (offsetX/offsetY), Zoom (50%-300%), Clear Slot, and crisp cutting keylines.
 */
import { PDFDocument } from 'pdf-lib';

export type PhotoPaperSize = '4x6' | 'A4';

export type PhotoPresetId =
  | '1-photo-1-page'
  | 'passport-8'
  | 'multi-1-per-page'
  | '2-top-bottom'
  | '2-left-right'
  | '4-grid'
  | 'custom-grid';

export type SlotFitMode = 'Fit' | 'Fill' | 'Stretch';

export interface NormalizedCropRect {
  x: number; // 0..1 from left
  y: number; // 0..1 from top
  w: number; // 0.05..1
  h: number; // 0.05..1
}

export interface PhotoSlotConfig {
  fit: SlotFitMode;
  rotation: number; // degrees: 0, 90, 180, 270
  zoom: number; // percentage: 50..300 (100 = base 1.0x)
  crop: NormalizedCropRect;
  offsetX?: number; // -1..1 horizontal pan/crop inside slot
  offsetY?: number; // -1..1 vertical pan/crop inside slot
  cleared?: boolean;
}

export interface PhotoPresetInfo {
  id: PhotoPresetId;
  label: string;
  shortDesc: string;
}

export const PHOTO_LAYOUT_PRESETS: PhotoPresetInfo[] = [
  { id: '1-photo-1-page', label: '1 Photo / 1 Page', shortDesc: 'Single photo centered on 1 sheet' },
  { id: 'passport-8', label: 'Passport 4×2 (8 Photos)', shortDesc: '8 passport photos (mix rows on 1 sheet)' },
  { id: 'multi-1-per-page', label: '1 Photo / Page (Multi)', shortDesc: 'Each uploaded photo on its own sheet' },
  { id: '2-top-bottom', label: '2 Images (Top/Bottom)', shortDesc: 'Horizontal split · 2 slots/sheet' },
  { id: '2-left-right', label: '2 Images (Left/Right)', shortDesc: 'Side-by-side split · 2 slots/sheet' },
  { id: '4-grid', label: '4 Images (2×2 Grid)', shortDesc: '4 slots on sheet · auto multi-page' },
  { id: 'custom-grid', label: 'Custom Grid', shortDesc: 'Custom rows × columns on sheet' },
];

export const DEFAULT_SLOT_CONFIG: PhotoSlotConfig = {
  fit: 'Fit',
  rotation: 0,
  zoom: 100,
  crop: { x: 0, y: 0, w: 1, h: 1 },
  offsetX: 0,
  offsetY: 0,
  cleared: false,
};

export interface SheetGeometry {
  preset: PhotoPresetId;
  paperSize: PhotoPaperSize;
  cols: number;
  rows: number;
  slotsPerPage: number;
  landscape: boolean;
  /** Physical sheet pixels at 300 DPI */
  canvasWidth: number;
  canvasHeight: number;
  /** PDF sheet size in points */
  pdfWidthPt: number;
  pdfHeightPt: number;
  /** Safe printable margins & grid gap in 300 DPI pixels */
  marginX: number;
  marginY: number;
  gapX: number;
  gapY: number;
  /** Exact normalized boxes for each slot on one sheet (xPct, yPct, wPct, hPct in 0..1) */
  slotBoxes: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    xPct: number;
    yPct: number;
    wPct: number;
    hPct: number;
  }>;
}

const A4_SHORT_PX = 2480; // 210mm @ 300 DPI
const A4_LONG_PX = 3508;  // 297mm @ 300 DPI
const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;

const P4X6_SHORT_PX = 1200; // 4 in (101.6mm) @ 300 DPI
const P4X6_LONG_PX = 1800;  // 6 in (152.4mm) @ 300 DPI
const P4X6_SHORT_PT = 288;  // 4 * 72 pt
const P4X6_LONG_PT = 432;   // 6 * 72 pt

const MM_TO_PX = 300 / 25.4;

export function computeSheetGeometry(
  preset: PhotoPresetId,
  customRows = 2,
  customCols = 2,
  firstImageAspect?: number,
  paperSize: PhotoPaperSize = '4x6'
): SheetGeometry {
  const safeRows = Math.max(1, Math.min(8, Math.floor(customRows || 2)));
  const safeCols = Math.max(1, Math.min(8, Math.floor(customCols || 2)));
  // Passport photos strictly belong on 10x15 cm (4x6 inch) photo paper, NEVER A4
  const effectivePaperSize: PhotoPaperSize = preset === 'passport-8' ? '4x6' : paperSize;
  const is4x6 = effectivePaperSize === '4x6';

  let cols = 1;
  let rows = 1;
  let landscape = false;
  let marginMm = is4x6 ? 4 : 8;
  let gapMm = is4x6 ? 2.5 : 4;

  switch (preset) {
    case '1-photo-1-page':
    case 'multi-1-per-page':
      cols = 1;
      rows = 1;
      landscape = Boolean(firstImageAspect && firstImageAspect > 1.05);
      marginMm = is4x6 ? 4 : 8;
      gapMm = 0;
      break;
    case 'passport-8':
      // Standard 4x2 (8 upright ~35x45mm passport photos) fitted cleanly on 6x4" (15x10 cm) landscape photo paper
      cols = 4;
      rows = 2;
      landscape = true;
      marginMm = 4;
      gapMm = 2.5;
      break;
    case '2-top-bottom':
      cols = 1;
      rows = 2;
      landscape = false;
      marginMm = is4x6 ? 4 : 8;
      gapMm = is4x6 ? 2.5 : 4;
      break;
    case '2-left-right':
      cols = 2;
      rows = 1;
      landscape = true;
      marginMm = is4x6 ? 4 : 8;
      gapMm = is4x6 ? 2.5 : 4;
      break;
    case '4-grid':
      cols = 2;
      rows = 2;
      landscape = Boolean(firstImageAspect && firstImageAspect > 1.15);
      marginMm = is4x6 ? 4 : 8;
      gapMm = is4x6 ? 2.5 : 4;
      break;
    case 'custom-grid':
      cols = safeCols;
      rows = safeRows;
      landscape = cols > rows && rows <= 2;
      marginMm = is4x6 ? 4 : 8;
      gapMm = is4x6 ? 2.5 : 4;
      break;
  }

  const shortPx = is4x6 ? P4X6_SHORT_PX : A4_SHORT_PX;
  const longPx = is4x6 ? P4X6_LONG_PX : A4_LONG_PX;
  const shortPt = is4x6 ? P4X6_SHORT_PT : A4_SHORT_PT;
  const longPt = is4x6 ? P4X6_LONG_PT : A4_LONG_PT;

  const canvasWidth = landscape ? longPx : shortPx;
  const canvasHeight = landscape ? shortPx : longPx;
  const pdfWidthPt = landscape ? longPt : shortPt;
  const pdfHeightPt = landscape ? shortPt : longPt;

  const marginX = Math.round(marginMm * MM_TO_PX);
  const marginY = Math.round(marginMm * MM_TO_PX);
  const gapX = cols > 1 ? Math.round(gapMm * MM_TO_PX) : 0;
  const gapY = rows > 1 ? Math.round(gapMm * MM_TO_PX) : 0;

  const slotBoxes: SheetGeometry['slotBoxes'] = [];
  const innerW = canvasWidth - marginX * 2 - gapX * (cols - 1);
  const innerH = canvasHeight - marginY * 2 - gapY * (rows - 1);
  const cellW = Math.floor(innerW / cols);
  const cellH = Math.floor(innerH / rows);
  const totalGridW = cellW * cols + gapX * (cols - 1);
  const totalGridH = cellH * rows + gapY * (rows - 1);
  // Center the entire slot grid symmetrically inside the sheet so right/bottom margins always equal left/top
  const startX = Math.round((canvasWidth - totalGridW) / 2);
  const startY = Math.round((canvasHeight - totalGridH) / 2);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = startX + c * (cellW + gapX);
      const y = startY + r * (cellH + gapY);
      slotBoxes.push({
        x,
        y,
        w: cellW,
        h: cellH,
        xPct: (x / canvasWidth) * 100,
        yPct: (y / canvasHeight) * 100,
        wPct: (cellW / canvasWidth) * 100,
        hPct: (cellH / canvasHeight) * 100,
      });
    }
  }

  return {
    preset,
    paperSize,
    cols,
    rows,
    slotsPerPage: cols * rows,
    landscape,
    canvasWidth,
    canvasHeight,
    pdfWidthPt,
    pdfHeightPt,
    marginX,
    marginY,
    gapX,
    gapY,
    slotBoxes,
  };
}

export function computeTotalPages(
  preset: PhotoPresetId,
  imageCount: number,
  customRows = 2,
  customCols = 2,
  paperSize: PhotoPaperSize = '4x6'
): number {
  const count = Math.max(0, imageCount);
  if (count === 0) return 1;
  const geom = computeSheetGeometry(preset, customRows, customCols, undefined, paperSize);
  if (preset === '1-photo-1-page' || preset === 'passport-8') {
    return 1;
  }
  return Math.max(1, Math.ceil(count / geom.slotsPerPage));
}

export function resolveSlotImageIndex(
  preset: PhotoPresetId,
  globalSlotIdx: number,
  imageCount: number,
  cleared?: boolean,
  passportSlotImages?: Record<number, number>
): number | null {
  if (cleared || imageCount <= 0) return null;
  if (preset === '1-photo-1-page') {
    return 0;
  }
  if (preset === 'passport-8') {
    if (passportSlotImages && typeof passportSlotImages[globalSlotIdx] === 'number') {
      return Math.min(imageCount - 1, Math.max(0, passportSlotImages[globalSlotIdx]));
    }
    if (imageCount === 1) return 0;
    if (imageCount === 2) return globalSlotIdx < 4 ? 0 : 1; // Top 4 / Bottom 4 split automatically
    return Math.floor(globalSlotIdx / 2) % imageCount; // Mix across rows 1..4
  }
  if (globalSlotIdx < imageCount) return globalSlotIdx;
  return null;
}

export interface MultiPagePhotoPdfOptions {
  images: Array<{ id: string; name: string; url: string }>;
  preset: PhotoPresetId;
  paperSize?: PhotoPaperSize;
  passportSlotImages?: Record<number, number>;
  customRows?: number;
  customCols?: number;
  colorMode: 'bw' | 'colour';
  slotConfigs: Record<number, PhotoSlotConfig>;
  /** Optional lower DPI for instant thumbnail regeneration vs 300 DPI for print export */
  dpiScale?: number;
}

export interface MultiPagePhotoPdfResult {
  file: File;
  totalPages: number;
  previewDataUrl: string;
  pageDataUrls: string[];
  layoutLabel: string;
  slotsPerPage: number;
}

export async function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

export function drawSlotOnCanvas(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  box: { x: number; y: number; w: number; h: number },
  cfg: PhotoSlotConfig,
  drawBorder: boolean,
  isBw: boolean,
  autoRotateToCell = false
) {
  const { x, y, w, h } = box;
  const crop = cfg.crop || { x: 0, y: 0, w: 1, h: 1 };
  const sx = Math.max(0, Math.min(img.naturalWidth - 1, crop.x * img.naturalWidth));
  const sy = Math.max(0, Math.min(img.naturalHeight - 1, crop.y * img.naturalHeight));
  const sw = Math.max(1, Math.min(img.naturalWidth - sx, crop.w * img.naturalWidth));
  const sh = Math.max(1, Math.min(img.naturalHeight - sy, crop.h * img.naturalHeight));

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  // Fill slot backdrop white
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x, y, w, h);

  if (isBw) {
    ctx.filter = 'grayscale(100%) contrast(110%)';
  }

  let deg = cfg.rotation || 0;
  if (autoRotateToCell && ((w > h && sh > sw) || (h > w && sw > sh))) {
    deg = (deg + 90) % 360;
  }
  const rotRad = (deg * Math.PI) / 180;
  const isQuarterTurn = Math.abs(deg % 180) === 90;
  const zoomFactor = Math.max(0.25, Math.min(3.5, (cfg.zoom ?? 100) / 100));

  const effW = isQuarterTurn ? sh : sw;
  const effH = isQuarterTurn ? sw : sh;

  let drawW = w;
  let drawH = h;

  if (cfg.fit === 'Stretch') {
    drawW = (isQuarterTurn ? h : w) * zoomFactor;
    drawH = (isQuarterTurn ? w : h) * zoomFactor;
  } else if (cfg.fit === 'Fill') {
    const coverScale = Math.max(w / effW, h / effH) * zoomFactor;
    drawW = sw * coverScale;
    drawH = sh * coverScale;
  } else {
    const containScale = Math.min(w / effW, h / effH) * zoomFactor;
    drawW = sw * containScale;
    drawH = sh * containScale;
  }

  const effDrawW = isQuarterTurn ? drawH : drawW;
  const effDrawH = isQuarterTurn ? drawW : drawH;
  const maxShiftX = Math.max(w * 0.45, Math.abs(effDrawW - w) / 2 + w * 0.2);
  const maxShiftY = Math.max(h * 0.45, Math.abs(effDrawH - h) / 2 + h * 0.2);
  const panX = Math.max(-1, Math.min(1, cfg.offsetX ?? 0)) * maxShiftX;
  const panY = Math.max(-1, Math.min(1, cfg.offsetY ?? 0)) * maxShiftY;

  const cx = x + w / 2 + panX;
  const cy = y + h / 2 + panY;
  ctx.translate(cx, cy);
  if (rotRad !== 0) {
    ctx.rotate(rotRad);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  if (drawBorder) {
    // Clamp cutting-guide keyline cleanly to visible intersection inside the cell
    const leftEdge = Math.max(x, cx - effDrawW / 2);
    const rightEdge = Math.min(x + w, cx + effDrawW / 2);
    const topEdge = Math.max(y, cy - effDrawH / 2);
    const bottomEdge = Math.min(y + h, cy + effDrawH / 2);
    const framedW = rightEdge - leftEdge;
    const framedH = bottomEdge - topEdge;
    if (framedW > 2 && framedH > 2) {
      const minSide = Math.min(w, h);
      const lw = minSide < 450 ? 1.5 : Math.max(2.5, Math.round(minSide * 0.0035));
      ctx.save();
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = lw;
      ctx.strokeRect(
        leftEdge + lw / 2,
        topEdge + lw / 2,
        Math.max(1, framedW - lw),
        Math.max(1, framedH - lw)
      );
      ctx.restore();
    }
  }
}

export async function generateMultiPagePhotoPdf(
  opts: MultiPagePhotoPdfOptions
): Promise<MultiPagePhotoPdfResult> {
  const {
    images,
    preset,
    paperSize = '4x6',
    passportSlotImages,
    customRows = 2,
    customCols = 2,
    colorMode,
    slotConfigs,
    dpiScale = 1,
  } = opts;

  const effectivePaperSize: PhotoPaperSize = preset === 'passport-8' ? '4x6' : paperSize;

  const loadedImgs = new Map<string, HTMLImageElement>();
  for (const item of images) {
    if (!loadedImgs.has(item.url)) {
      loadedImgs.set(item.url, await loadHtmlImage(item.url));
    }
  }

  const baseGeom = computeSheetGeometry(preset, customRows, customCols, undefined, effectivePaperSize);
  const totalPages = computeTotalPages(preset, images.length, customRows, customCols, effectivePaperSize);
  const isBw = colorMode === 'bw';

  const pdfDoc = await PDFDocument.create();
  const pageDataUrls: string[] = [];

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const drawBorder = true;

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const leadGlobalSlot = pageIdx * baseGeom.slotsPerPage;
    const leadImgIdx = resolveSlotImageIndex(preset, leadGlobalSlot, images.length, false, passportSlotImages);
    const leadImg = leadImgIdx !== null && images[leadImgIdx] ? loadedImgs.get(images[leadImgIdx].url) : undefined;
    let leadEffAspect: number | undefined = undefined;
    if (leadImg) {
      const leadRot = Math.abs((slotConfigs[leadGlobalSlot]?.rotation || 0) % 180) === 90;
      leadEffAspect = leadRot
        ? leadImg.naturalHeight / Math.max(1, leadImg.naturalWidth)
        : leadImg.naturalWidth / Math.max(1, leadImg.naturalHeight);
    }

    const pageGeom = computeSheetGeometry(preset, customRows, customCols, leadEffAspect, effectivePaperSize);
    const targetW = Math.round(pageGeom.canvasWidth * dpiScale);
    const targetH = Math.round(pageGeom.canvasHeight * dpiScale);
    canvas.width = targetW;
    canvas.height = targetH;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.restore();

    for (let sIdx = 0; sIdx < pageGeom.slotsPerPage; sIdx++) {
      const globalSlotIdx = pageIdx * pageGeom.slotsPerPage + sIdx;
      const box = pageGeom.slotBoxes[sIdx];
      const scaledBox = {
        x: Math.round(box.x * dpiScale),
        y: Math.round(box.y * dpiScale),
        w: Math.round(box.w * dpiScale),
        h: Math.round(box.h * dpiScale),
      };

      const cfg: PhotoSlotConfig = {
        ...DEFAULT_SLOT_CONFIG,
        ...(slotConfigs[globalSlotIdx] || {}),
      };

      const imgIdx = resolveSlotImageIndex(preset, globalSlotIdx, images.length, cfg.cleared, passportSlotImages);
      if (imgIdx === null || !images[imgIdx]) {
        continue;
      }

      const imgEl = loadedImgs.get(images[imgIdx].url);
      if (!imgEl) continue;

      drawSlotOnCanvas(ctx, imgEl, scaledBox, cfg, drawBorder, isBw, false);
    }

    const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.94);
    pageDataUrls.push(jpegDataUrl);

    const base64 = jpegDataUrl.split(',')[1];
    const binStr = atob(base64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);

    const jpgImage = await pdfDoc.embedJpg(bytes);
    const pdfPage = pdfDoc.addPage([pageGeom.pdfWidthPt, pageGeom.pdfHeightPt]);
    pdfPage.drawImage(jpgImage, {
      x: 0,
      y: 0,
      width: pageGeom.pdfWidthPt,
      height: pageGeom.pdfHeightPt,
    });
  }

  const geom = baseGeom;
  const pdfBytes = await pdfDoc.save();
  const presetInfo = PHOTO_LAYOUT_PRESETS.find((p) => p.id === preset);
  const layoutLabel =
    preset === 'passport-8'
      ? 'Passport 8-up'
      : preset === 'custom-grid'
        ? `Custom Grid (${geom.rows}×${geom.cols})`
        : presetInfo?.label || `${effectivePaperSize} Photo Sheet`;

  const safeSlug = layoutLabel.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '');
  const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
  const file = new File([blob], `Photo_${effectivePaperSize}_${safeSlug}.pdf`, {
    type: 'application/pdf',
    lastModified: Date.now(),
  });

  return {
    file,
    totalPages,
    previewDataUrl: pageDataUrls[0] || '',
    pageDataUrls,
    layoutLabel,
    slotsPerPage: geom.slotsPerPage,
  };
}

export interface PhotoSheetOptions {
  imageSrc?: string;
  imageSources?: string[];
  layoutLabel?: string;
  preset?: PhotoPresetId;
  colorMode: 'bw' | 'colour';
  fitMode?: 'fit' | 'fill' | 'stretch' | 'contain' | 'cover';
  paperSize?: string;
  customCols?: number;
  customRows?: number;
  rotations?: number[];
  zooms?: number[];
  offsets?: Array<{ x: number; y: number }>;
}

export interface GeneratedPhotoSheet {
  file: File;
  previewDataUrl: string;
  widthPx: number;
  heightPx: number;
}

export async function generateUltraHdPhotoSheet(
  opts: PhotoSheetOptions
): Promise<GeneratedPhotoSheet> {
  const urls = (opts.imageSources && opts.imageSources.length > 0)
    ? opts.imageSources
    : (opts.imageSrc ? [opts.imageSrc] : []);
  const images = urls.map((url, idx) => ({ id: `img-${idx}`, name: `Photo ${idx + 1}`, url }));
  const preset: PhotoPresetId = opts.preset || '1-photo-1-page';
  const paperSize: PhotoPaperSize = opts.paperSize === 'A4' ? 'A4' : '4x6';
  const fit: SlotFitMode = opts.fitMode === 'stretch'
    ? 'Stretch'
    : (opts.fitMode === 'fill' || opts.fitMode === 'cover')
      ? 'Fill'
      : 'Fit';
  const slotConfigs: Record<number, PhotoSlotConfig> = {};
  for (let i = 0; i < 64; i++) {
    slotConfigs[i] = {
      fit,
      rotation: opts.rotations?.[i] ?? 0,
      zoom: typeof opts.zooms?.[i] === 'number' ? Math.max(50, Math.min(300, 100 + opts.zooms[i])) : 100,
      crop: { x: 0, y: 0, w: 1, h: 1 },
      offsetX: opts.offsets?.[i]?.x ?? 0,
      offsetY: opts.offsets?.[i]?.y ?? 0,
    };
  }
  const res = await generateMultiPagePhotoPdf({
    images,
    preset,
    paperSize,
    customCols: opts.customCols,
    customRows: opts.customRows,
    colorMode: opts.colorMode,
    slotConfigs,
  });
  const geom = computeSheetGeometry(preset, opts.customRows, opts.customCols, undefined, paperSize);
  return {
    file: res.file,
    previewDataUrl: res.previewDataUrl,
    widthPx: geom.canvasWidth,
    heightPx: geom.canvasHeight,
  };
}
