/**
 * Multi-page 300 DPI Fixed A4 Photo Sheet & PDF Generator.
 * Renders uploaded photos with per-slot Fit/Fill/Stretch, Rotate, Crop, Zoom (50%-300%),
 * Clear Slot, and auto-pagination onto crisp Fixed A4 PDF sheets ready for Virtual/Physical Printers.
 */
import { PDFDocument } from 'pdf-lib';

export type PhotoPresetId =
  | '1-photo-1-page'
  | 'passport-8'
  | 'multi-1-per-page'
  | 'full-sheet'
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
  cleared?: boolean;
}

export interface PhotoPresetInfo {
  id: PhotoPresetId;
  label: string;
  shortDesc: string;
}

export const PHOTO_LAYOUT_PRESETS: PhotoPresetInfo[] = [
  { id: '1-photo-1-page', label: '1 Photo / 1 Page', shortDesc: 'Single photo centered on 1 A4 page' },
  { id: 'passport-8', label: 'Passport Size (8 Photos)', shortDesc: '8-photo 35×45mm grid on A4' },
  { id: 'multi-1-per-page', label: '1 Photo / Page (Multi)', shortDesc: 'Each uploaded photo on its own A4 page' },
  { id: 'full-sheet', label: '1 Image (Full Sheet)', shortDesc: 'Covers entire A4 sheet edge-to-edge' },
  { id: '2-top-bottom', label: '2 Images (Top/Bottom)', shortDesc: 'Horizontal split · 2 slots/page' },
  { id: '2-left-right', label: '2 Images (Left/Right)', shortDesc: 'Side-by-side split · 2 slots/page' },
  { id: '4-grid', label: '4 Images (2x2 Grid)', shortDesc: '4 slots on sheet · auto multi-page' },
  { id: 'custom-grid', label: 'Custom Grid', shortDesc: 'Custom rows × columns on A4' },
];

export const DEFAULT_SLOT_CONFIG: PhotoSlotConfig = {
  fit: 'Fit',
  rotation: 0,
  zoom: 100,
  crop: { x: 0, y: 0, w: 1, h: 1 },
  cleared: false,
};

export interface SheetGeometry {
  preset: PhotoPresetId;
  cols: number;
  rows: number;
  slotsPerPage: number;
  landscape: boolean;
  /** Physical A4 pixels at 300 DPI */
  canvasWidth: number;
  canvasHeight: number;
  /** PDF A4 size in points */
  pdfWidthPt: number;
  pdfHeightPt: number;
  /** Safe printable margins & grid gap in 300 DPI pixels */
  marginX: number;
  marginY: number;
  gapX: number;
  gapY: number;
  /** Exact normalized boxes for each slot on one A4 sheet (xPct, yPct, wPct, hPct in 0..1) */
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
const MM_TO_PX = 300 / 25.4;

export function computeSheetGeometry(
  preset: PhotoPresetId,
  customRows = 2,
  customCols = 2
): SheetGeometry {
  const safeRows = Math.max(1, Math.min(8, Math.floor(customRows || 2)));
  const safeCols = Math.max(1, Math.min(8, Math.floor(customCols || 2)));

  let cols = 1;
  let rows = 1;
  let landscape = false;
  let marginMm = 10;
  let gapMm = 5;

  switch (preset) {
    case '1-photo-1-page':
    case 'multi-1-per-page':
      cols = 1;
      rows = 1;
      marginMm = 12;
      gapMm = 0;
      break;
    case 'full-sheet':
      cols = 1;
      rows = 1;
      marginMm = 0;
      gapMm = 0;
      break;
    case 'passport-8':
      cols = 2;
      rows = 4;
      marginMm = 12;
      gapMm = 5;
      break;
    case '2-top-bottom':
      cols = 1;
      rows = 2;
      marginMm = 10;
      gapMm = 6;
      break;
    case '2-left-right':
      cols = 2;
      rows = 1;
      landscape = true;
      marginMm = 10;
      gapMm = 6;
      break;
    case '4-grid':
      cols = 2;
      rows = 2;
      marginMm = 10;
      gapMm = 6;
      break;
    case 'custom-grid':
      cols = safeCols;
      rows = safeRows;
      landscape = cols > rows && rows <= 2;
      marginMm = 9;
      gapMm = 4;
      break;
  }

  const canvasWidth = landscape ? A4_LONG_PX : A4_SHORT_PX;
  const canvasHeight = landscape ? A4_SHORT_PX : A4_LONG_PX;
  const pdfWidthPt = landscape ? A4_LONG_PT : A4_SHORT_PT;
  const pdfHeightPt = landscape ? A4_SHORT_PT : A4_LONG_PT;

  const marginX = Math.round(marginMm * MM_TO_PX);
  const marginY = Math.round(marginMm * MM_TO_PX);
  const gapX = cols > 1 ? Math.round(gapMm * MM_TO_PX) : 0;
  const gapY = rows > 1 ? Math.round(gapMm * MM_TO_PX) : 0;

  const slotBoxes: SheetGeometry['slotBoxes'] = [];

  if (preset === 'passport-8') {
    // Authentic 35 x 45 mm passport grid centered on A4
    const cellW = Math.round(35 * MM_TO_PX);
    const cellH = Math.round(45 * MM_TO_PX);
    const passGapX = Math.round(12 * MM_TO_PX);
    const passGapY = Math.round(8 * MM_TO_PX);
    const totalW = cols * cellW + (cols - 1) * passGapX;
    const totalH = rows * cellH + (rows - 1) * passGapY;
    const startX = Math.round((canvasWidth - totalW) / 2);
    const startY = Math.round((canvasHeight - totalH) / 2);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = startX + c * (cellW + passGapX);
        const y = startY + r * (cellH + passGapY);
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
  } else {
    const innerW = canvasWidth - marginX * 2 - gapX * (cols - 1);
    const innerH = canvasHeight - marginY * 2 - gapY * (rows - 1);
    const cellW = Math.floor(innerW / cols);
    const cellH = Math.floor(innerH / rows);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = marginX + c * (cellW + gapX);
        const y = marginY + r * (cellH + gapY);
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
  }

  return {
    preset,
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
  customCols = 2
): number {
  const count = Math.max(0, imageCount);
  if (count === 0) return 1;
  const geom = computeSheetGeometry(preset, customRows, customCols);
  if (preset === '1-photo-1-page' || preset === 'passport-8' || preset === 'full-sheet') {
    return 1;
  }
  return Math.max(1, Math.ceil(count / geom.slotsPerPage));
}

export function resolveSlotImageIndex(
  preset: PhotoPresetId,
  globalSlotIdx: number,
  imageCount: number,
  cleared?: boolean
): number | null {
  if (cleared || imageCount <= 0) return null;
  if (preset === 'passport-8' || preset === '1-photo-1-page' || preset === 'full-sheet') {
    return 0;
  }
  if (globalSlotIdx < imageCount) return globalSlotIdx;
  return null;
}

export interface MultiPagePhotoPdfOptions {
  images: Array<{ id: string; name: string; url: string }>;
  preset: PhotoPresetId;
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
  isBw: boolean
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

  const rotRad = ((cfg.rotation || 0) * Math.PI) / 180;
  const isQuarterTurn = Math.abs(cfg.rotation % 180) === 90;
  const zoomFactor = Math.max(0.25, Math.min(3.5, (cfg.zoom ?? 100) / 100));

  // Natural aspect ratio after rotation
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
    // 'Fit' (whole cropped image inside box without clipping edges at 100% zoom)
    const containScale = Math.min(w / effW, h / effH) * zoomFactor;
    drawW = sw * containScale;
    drawH = sh * containScale;
  }

  const cx = x + w / 2;
  const cy = y + h / 2;
  ctx.translate(cx, cy);
  if (rotRad !== 0) {
    ctx.rotate(rotRad);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  if (drawBorder) {
    ctx.save();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = Math.max(2, Math.round(w * 0.002));
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }
}

export async function generateMultiPagePhotoPdf(
  opts: MultiPagePhotoPdfOptions
): Promise<MultiPagePhotoPdfResult> {
  const {
    images,
    preset,
    customRows = 2,
    customCols = 2,
    colorMode,
    slotConfigs,
    dpiScale = 1,
  } = opts;

  const geom = computeSheetGeometry(preset, customRows, customCols);
  const totalPages = computeTotalPages(preset, images.length, customRows, customCols);
  const isBw = colorMode === 'bw';

  // Preload unique referenced images once
  const loadedImgs = new Map<string, HTMLImageElement>();
  for (const item of images) {
    if (!loadedImgs.has(item.url)) {
      loadedImgs.set(item.url, await loadHtmlImage(item.url));
    }
  }

  const pdfDoc = await PDFDocument.create();
  const pageDataUrls: string[] = [];

  const targetW = Math.round(geom.canvasWidth * dpiScale);
  const targetH = Math.round(geom.canvasHeight * dpiScale);

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const drawBorder = preset !== 'full-sheet';

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.restore();

    for (let sIdx = 0; sIdx < geom.slotsPerPage; sIdx++) {
      const globalSlotIdx = pageIdx * geom.slotsPerPage + sIdx;
      const box = geom.slotBoxes[sIdx];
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

      const imgIdx = resolveSlotImageIndex(preset, globalSlotIdx, images.length, cfg.cleared);
      if (imgIdx === null || !images[imgIdx]) {
        if (drawBorder) {
          ctx.save();
          ctx.strokeStyle = '#e2e8f0';
          ctx.lineWidth = Math.max(1.5, Math.round(scaledBox.w * 0.0015));
          ctx.strokeRect(scaledBox.x, scaledBox.y, scaledBox.w, scaledBox.h);
          ctx.restore();
        }
        continue;
      }

      const imgEl = loadedImgs.get(images[imgIdx].url);
      if (!imgEl) continue;

      drawSlotOnCanvas(ctx, imgEl, scaledBox, cfg, drawBorder, isBw);
    }

    const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.93);
    pageDataUrls.push(jpegDataUrl);

    const base64 = jpegDataUrl.split(',')[1];
    const binStr = atob(base64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);

    const jpgImage = await pdfDoc.embedJpg(bytes);
    const pdfPage = pdfDoc.addPage([geom.pdfWidthPt, geom.pdfHeightPt]);
    pdfPage.drawImage(jpgImage, {
      x: 0,
      y: 0,
      width: geom.pdfWidthPt,
      height: geom.pdfHeightPt,
    });
  }

  const pdfBytes = await pdfDoc.save();
  const presetInfo = PHOTO_LAYOUT_PRESETS.find((p) => p.id === preset);
  const layoutLabel =
    preset === 'custom-grid'
      ? `Custom Grid (${geom.rows}×${geom.cols})`
      : presetInfo?.label || 'A4 Photo Sheet';

  const safeSlug = layoutLabel.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '');
  const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
  const file = new File([blob], `Photo_A4_${safeSlug}.pdf`, {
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

/** Backwards-compatible helper interface kept so no legacy callers break */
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
    };
  }
  const res = await generateMultiPagePhotoPdf({
    images,
    preset,
    customCols: opts.customCols,
    customRows: opts.customRows,
    colorMode: opts.colorMode,
    slotConfigs,
  });
  const geom = computeSheetGeometry(preset, opts.customRows, opts.customCols);
  return {
    file: res.file,
    previewDataUrl: res.previewDataUrl,
    widthPx: geom.canvasWidth,
    heightPx: geom.canvasHeight,
  };
}
