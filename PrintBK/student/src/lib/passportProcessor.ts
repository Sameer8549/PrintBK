/**
 * 4x6 inch (4R) 300 DPI Passport Photo Sheet Processor.
 * 1. Auto-adjust & crop: centers/straightens face (native FaceDetector + canvas skin/subject fallback),
 *    applies subtle histogram brightness/contrast balancing, and crops to exact 35mm x 45mm ratio.
 * 2. 4x6 Sheet (1200 x 1800 px @ 300 DPI): pure white portrait sheet with 2 cols x 4 rows (8 photos),
 *    even white gutters, clean outer margins, and crisp 1-2px solid black cutting keylines.
 */

export interface PassportProcessOptions {
  /** Extra manual user rotation in multiples of 90 degrees */
  manualRotationDeg?: number;
  /** Render monochrome B&W instead of full colour */
  isBw?: boolean;
  /** Disable auto straighten/crop if user explicitly toggles raw fit */
  autoAdjust?: boolean;
}

export interface PassportProcessResult {
  sheetCanvas: HTMLCanvasElement;
  sheetDataUrl: string;
  jpgBlob: Blob;
  pngBlob: Blob;
  widthPx: 1200;
  heightPx: 1800;
  straightenDeg: number;
  toneAdjusted: boolean;
  detectedMethod: 'face-detector' | 'vision-heuristic' | 'center-crop';
}

const SHEET_W = 1200; // 4 in @ 300 DPI
const SHEET_H = 1800; // 6 in @ 300 DPI
const PASSPORT_ASPECT = 35 / 45; // 0.7777778

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function loadImg(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(e);
    img.src = src;
  });
}

/**
 * Rotates raw uploaded image by manual multiples of 90deg onto an offscreen source canvas
 * so EXIF/manual orientation is normalized cleanly before face analysis.
 */
function buildOrientedSourceCanvas(img: HTMLImageElement, manualRotationDeg: number): HTMLCanvasElement {
  const deg = (((manualRotationDeg || 0) % 360) + 360) % 360;
  const swap = deg === 90 || deg === 270;
  const w = swap ? img.naturalHeight : img.naturalWidth;
  const h = swap ? img.naturalWidth : img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const ctx = canvas.getContext('2d')!;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  if (deg !== 0) ctx.rotate((deg * Math.PI) / 180);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  return canvas;
}

interface AnalysisResult {
  cxNorm: number;
  topNorm: number;
  faceHeightNorm: number;
  straightenDeg: number;
  lut: Uint8Array;
  toneAdjusted: boolean;
  detectedMethod: 'face-detector' | 'vision-heuristic' | 'center-crop';
}

function buildToneLut(data: Uint8ClampedArray): { lut: Uint8Array; toneAdjusted: boolean } {
  const hist = new Uint32Array(256);
  let totalPixels = 0;
  let sumL = 0;

  for (let i = 0; i < data.length; i += 4) {
    const l = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    hist[l]++;
    sumL += l;
    totalPixels++;
  }

  const p2Target = Math.floor(totalPixels * 0.02);
  const p98Target = Math.floor(totalPixels * 0.98);
  let acc = 0;
  let p2 = 0;
  let p98 = 255;
  for (let b = 0; b < 256; b++) {
    acc += hist[b];
    if (acc >= p2Target && p2 === 0 && b > 0) p2 = b;
    if (acc >= p98Target) {
      p98 = b;
      break;
    }
  }

  const meanL = totalPixels > 0 ? sumL / totalPixels : 128;
  const span = Math.max(60, p98 - p2);
  // Subtle natural tone curve: slight contrast lift + gentle mid-tone centering
  const rawGain = clamp(238 / span, 1.0, 1.24);
  const gain = 1 + (rawGain - 1) * 0.55;
  const brightnessShift = clamp((132 - meanL) * 0.25, -10, 16);

  const toneAdjusted = Math.abs(gain - 1) > 0.02 || Math.abs(brightnessShift) > 2;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = clamp(Math.round((v - 128) * gain + 128 + brightnessShift), 0, 255);
  }
  return { lut, toneAdjusted };
}

async function analyzePortrait(source: HTMLCanvasElement): Promise<AnalysisResult> {
  const maxAna = 180;
  const scale = Math.min(1, maxAna / Math.max(source.width, source.height));
  const aw = Math.max(24, Math.round(source.width * scale));
  const ah = Math.max(24, Math.round(source.height * scale));

  const anaCanvas = document.createElement('canvas');
  anaCanvas.width = aw;
  anaCanvas.height = ah;
  const actx = anaCanvas.getContext('2d')!;
  actx.drawImage(source, 0, 0, aw, ah);
  const imgData = actx.getImageData(0, 0, aw, ah);
  const { data } = imgData;

  const { lut, toneAdjusted } = buildToneLut(data);

  // 1. Try native Chromium FaceDetector API (zero bundle size, real landmarks)
  try {
    const FD = (window as any).FaceDetector;
    if (FD) {
      const detector = new FD({ fastMode: false, maxDetectedFaces: 3 });
      const faces = await Promise.race([
        detector.detect(source),
        new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 600)),
      ]);
      if (Array.isArray(faces) && faces.length > 0) {
        faces.sort((a, b) => (b.boundingBox?.width * b.boundingBox?.height) - (a.boundingBox?.width * a.boundingBox?.height));
        const primary = faces[0];
        const bb = primary.boundingBox;
        let straightenDeg = 0;

        if (Array.isArray(primary.landmarks)) {
          const leftEye = primary.landmarks.find((l: any) => l.type === 'leftEye' || l.type === 'eye');
          const eyes = primary.landmarks.filter((l: any) => l.type === 'eye');
          const rightEye = primary.landmarks.find((l: any) => l.type === 'rightEye') || (eyes.length >= 2 ? eyes[1] : null);
          const e1 = leftEye?.locations?.[0] || leftEye;
          const e2 = rightEye?.locations?.[0] || rightEye;
          if (e1 && e2 && Math.abs(e2.x - e1.x) > 4) {
            const dx = e2.x > e1.x ? e2.x - e1.x : e1.x - e2.x;
            const dy = e2.x > e1.x ? e2.y - e1.y : e1.y - e2.y;
            const angle = Math.atan2(dy, dx) * (180 / Math.PI);
            straightenDeg = clamp(-angle, -12, 12);
          }
        }

        return {
          cxNorm: (bb.x + bb.width / 2) / source.width,
          topNorm: bb.y / source.height,
          faceHeightNorm: bb.height / source.height,
          straightenDeg,
          lut,
          toneAdjusted,
          detectedMethod: 'face-detector',
        };
      }
    }
  } catch {
    // Fallback below cleanly
  }

  // 2. Deterministic Vision Heuristic Fallback (background-delta + skin-tone & symmetry centroid)
  // Sample top-left & top-right background corners
  let bgR = 0, bgG = 0, bgB = 0, bgN = 0;
  const patch = Math.max(3, Math.floor(aw * 0.06));
  for (let y = 0; y < patch; y++) {
    for (let x = 0; x < patch; x++) {
      for (const sx of [x, aw - 1 - x]) {
        const idx = (y * aw + sx) * 4;
        bgR += data[idx];
        bgG += data[idx + 1];
        bgB += data[idx + 2];
        bgN++;
      }
    }
  }
  bgR /= Math.max(1, bgN);
  bgG /= Math.max(1, bgN);
  bgB /= Math.max(1, bgN);

  let weightedX = 0;
  let totalW = 0;
  let topHeadRow = -1;
  let upperXSum = 0, upperWSum = 0;
  let midXSum = 0, midWSum = 0;

  for (let y = Math.floor(ah * 0.04); y < Math.floor(ah * 0.72); y++) {
    let rowFg = 0;
    const ny = y / ah;
    for (let x = Math.floor(aw * 0.12); x < Math.floor(aw * 0.88); x++) {
      const idx = (y * aw + x) * 4;
      const r = data[idx], g = data[idx + 1], b = data[idx + 2];
      const bgDist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
      const isSkin = r > 55 && g > 38 && b > 20 && r > g && r > b && (r - g) >= 8 && (r - b) >= 14;
      const fgScore = (isSkin ? 2.4 : 0) + (bgDist > 52 ? 1.0 : 0);

      if (fgScore > 0.8) {
        const nx = x / aw;
        // Center prior favors primary centered subject
        const centerPrior = 1 - Math.abs(nx - 0.5) * 0.7;
        const w = fgScore * centerPrior;
        weightedX += nx * w;
        totalW += w;
        rowFg += w;

        if (ny >= 0.12 && ny <= 0.34) {
          upperXSum += nx * w;
          upperWSum += w;
        } else if (ny > 0.34 && ny <= 0.55) {
          midXSum += nx * w;
          midWSum += w;
        }
      }
    }
    if (topHeadRow === -1 && rowFg > aw * 0.14) {
      topHeadRow = y;
    }
  }

  if (totalW > 12) {
    const cxNorm = clamp(weightedX / totalW, 0.25, 0.75);
    const topNorm = topHeadRow >= 0 ? clamp((topHeadRow / ah) + 0.04, 0.04, 0.45) : 0.14;
    let straightenDeg = 0;
    if (upperWSum > 4 && midWSum > 4) {
      const ux = upperXSum / upperWSum;
      const mx = midXSum / midWSum;
      const rawTilt = Math.atan2(ux - mx, 0.22) * (180 / Math.PI);
      // Only straighten subtle real tilt (>1.2deg), clamp cleanly to +-6deg
      if (Math.abs(rawTilt) > 1.2) {
        straightenDeg = clamp(-rawTilt * 0.5, -6, 6);
      }
    }

    return {
      cxNorm,
      topNorm,
      faceHeightNorm: 0.44,
      straightenDeg,
      lut,
      toneAdjusted,
      detectedMethod: 'vision-heuristic',
    };
  }

  return {
    cxNorm: 0.5,
    topNorm: 0.12,
    faceHeightNorm: 0.45,
    straightenDeg: 0,
    lut,
    toneAdjusted,
    detectedMethod: 'center-crop',
  };
}

/**
 * Generates an exact 35mm x 45mm high-resolution cropped portrait canvas (620 x 796 px)
 * applying straightening rotation, head-and-shoulders framing, and subtle LUT tone balance.
 */
function renderCroppedPassportTile(
  source: HTMLCanvasElement,
  analysis: AnalysisResult,
  autoAdjust: boolean,
  isBw: boolean
): HTMLCanvasElement {
  const tileW = 620;
  const tileH = Math.round(tileW / PASSPORT_ASPECT); // 797 px (exact 35:45)
  const tileCanvas = document.createElement('canvas');
  tileCanvas.width = tileW;
  tileCanvas.height = tileH;
  const ctx = tileCanvas.getContext('2d')!;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, tileW, tileH);

  const deg = autoAdjust ? analysis.straightenDeg : 0;
  const rad = (deg * Math.PI) / 180;

  // Compute safe crop window inside rotated source without showing empty corner triangles
  let cropH: number;
  let cropW: number;
  let cx: number;
  let topY: number;

  if (autoAdjust) {
    // Passport ISO framing: face occupies ~42-48% of crop height, headroom ~12% above crown
    const idealCropH = clamp(
      (analysis.faceHeightNorm / 0.43) * source.height,
      source.height * 0.45,
      source.height
    );
    const maxCropByWidth = source.width / PASSPORT_ASPECT;
    cropH = Math.min(idealCropH, source.height, maxCropByWidth);
    cropW = cropH * PASSPORT_ASPECT;

    // Slight shrink factor when rotated so rotated bounds remain 100% covered inside source
    if (Math.abs(deg) > 0.2) {
      const sinA = Math.abs(Math.sin(rad));
      const cosA = Math.abs(Math.cos(rad));
      const boundW = cropW * cosA + cropH * sinA;
      const boundH = cropW * sinA + cropH * cosA;
      const safetyScale = Math.min(1, source.width / Math.max(1, boundW), source.height / Math.max(1, boundH));
      cropW *= safetyScale;
      cropH *= safetyScale;
    }

    cx = clamp(analysis.cxNorm * source.width, cropW / 2, source.width - cropW / 2);
    const crownHeadroom = analysis.topNorm * source.height - cropH * 0.14;
    topY = clamp(crownHeadroom, 0, source.height - cropH);
  } else {
    // Pure centered 35:45 aspect crop preserving maximum frame
    cropH = Math.min(source.height, source.width / PASSPORT_ASPECT);
    cropW = cropH * PASSPORT_ASPECT;
    cx = source.width / 2;
    topY = (source.height - cropH) / 2;
  }

  const cy = topY + cropH / 2;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // Map source rotated around (cx, cy) cleanly into tile [0..tileW, 0..tileH]
  ctx.translate(tileW / 2, tileH / 2);
  ctx.scale(tileW / cropW, tileH / cropH);
  if (rad !== 0) ctx.rotate(rad);
  ctx.drawImage(source, -cx, -cy);
  ctx.restore();

  // Apply subtle tone balancing LUT + optional B&W conversion directly at pixel level
  if (analysis.toneAdjusted || isBw) {
    const imgData = ctx.getImageData(0, 0, tileW, tileH);
    const px = imgData.data;
    const lut = analysis.lut;
    for (let i = 0; i < px.length; i += 4) {
      const r = analysis.toneAdjusted ? lut[px[i]] : px[i];
      const g = analysis.toneAdjusted ? lut[px[i + 1]] : px[i + 1];
      const b = analysis.toneAdjusted ? lut[px[i + 2]] : px[i + 2];
      if (isBw) {
        const gray = clamp(Math.round(0.299 * r + 0.587 * g + 0.114 * b), 0, 255);
        px[i] = gray;
        px[i + 1] = gray;
        px[i + 2] = gray;
      } else {
        px[i] = r;
        px[i + 1] = g;
        px[i + 2] = b;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }

  return tileCanvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode image'))),
      type,
      quality
    );
  });
}

/**
 * Generates a high-resolution 4x6 inch (1200 x 1800 px at 300 DPI) pure white portrait sheet
 * containing 2 columns x 4 rows (8 photos) in 35mm x 45mm passport ratio with crisp 2px solid
 * black cutting keylines, even white gutters, and clean outer margins.
 */
export async function generatePassport4x6Sheet(
  imageSrc: string,
  options: PassportProcessOptions = {}
): Promise<PassportProcessResult> {
  const { manualRotationDeg = 0, isBw = false, autoAdjust = true } = options;

  const img = await loadImg(imageSrc);
  const orientedSource = buildOrientedSourceCanvas(img, manualRotationDeg);
  const analysis = await analyzePortrait(orientedSource);
  const croppedTile = renderCroppedPassportTile(orientedSource, analysis, autoAdjust, isBw);

  const sheetCanvas = document.createElement('canvas');
  sheetCanvas.width = SHEET_W;
  sheetCanvas.height = SHEET_H;
  const ctx = sheetCanvas.getContext('2d')!;

  // Pure white 4x6 portrait sheet background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, SHEET_W, SHEET_H);

  // Grid geometry: 2 cols x 4 rows of 35x45 ratio inside 1200 x 1800 px
  const cols = 2;
  const rows = 4;
  const outerMarginY = 54;
  const gutterX = 36;
  const gutterY = 32;

  const cellH = Math.floor((SHEET_H - outerMarginY * 2 - gutterY * (rows - 1)) / rows); // 399 px
  const cellW = Math.round(cellH * PASSPORT_ASPECT); // 310 px (exact 35:45)

  const gridTotalW = cols * cellW + (cols - 1) * gutterX;
  const gridTotalH = rows * cellH + (rows - 1) * gutterY;
  const startX = Math.round((SHEET_W - gridTotalW) / 2);
  const startY = Math.round((SHEET_H - gridTotalH) / 2);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = startX + c * (cellW + gutterX);
      const y = startY + r * (cellH + gutterY);

      ctx.drawImage(croppedTile, x, y, cellW, cellH);

      // Thin, crisp 2px solid black border (keyline cutting guide) around each photo
      ctx.save();
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, cellW - 2, cellH - 2);
      ctx.restore();
    }
  }

  const sheetDataUrl = sheetCanvas.toDataURL('image/jpeg', 0.95);
  const [jpgBlob, pngBlob] = await Promise.all([
    canvasToBlob(sheetCanvas, 'image/jpeg', 0.95),
    canvasToBlob(sheetCanvas, 'image/png'),
  ]);

  return {
    sheetCanvas,
    sheetDataUrl,
    jpgBlob,
    pngBlob,
    widthPx: 1200,
    heightPx: 1800,
    straightenDeg: autoAdjust ? Number(analysis.straightenDeg.toFixed(1)) : 0,
    toneAdjusted: analysis.toneAdjusted,
    detectedMethod: analysis.detectedMethod,
  };
}
