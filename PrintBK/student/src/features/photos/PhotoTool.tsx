import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon, Brand, Button } from '../../components/ui';
import { Screen } from '../../lib/types';
import { notify } from '../../lib/store';
import { useBasket, fileFromRaw, rawFileMap } from '../../store/basket';
import { useShopConfig } from '../../store/shopConfig';
import { api } from '../../services/api';
import { saveFileBlob } from '../../lib/fileStorage';
import { PassportProcessResult, generatePassport4x6Sheet } from '../../lib/passportProcessor';
import {
  DEFAULT_SLOT_CONFIG,
  PHOTO_LAYOUT_PRESETS,
  PhotoPresetId,
  PhotoSlotConfig,
  SlotFitMode,
  computeSheetGeometry,
  computeTotalPages,
  drawSlotOnCanvas,
  generateMultiPagePhotoPdf,
  loadHtmlImage,
  resolveSlotImageIndex,
} from '../../lib/photoSheet';

interface UploadedPhotoItem {
  id: string;
  name: string;
  sizeBytes: number;
  url: string;
  aspect: number;
}

function normalizeInitialPreset(initial?: string): PhotoPresetId {
  // Default to 4x6 Passport (8 Photos) 300 DPI printable sheet
  if (!initial || initial === '1') return 'passport-8';
  if (PHOTO_LAYOUT_PRESETS.some((p) => p.id === initial)) return initial as PhotoPresetId;
  return 'passport-8';
}

const ORDERED_PRESETS: PhotoPresetId[] = [
  'passport-8',
  '1-photo-1-page',
  'multi-1-per-page',
  'full-sheet',
  '2-top-bottom',
  '2-left-right',
  '4-grid',
  'custom-grid',
];

const SIMPLE_PRESET_LABELS: Record<PhotoPresetId, string> = {
  'passport-8': '4×6 Passport (8)',
  '1-photo-1-page': '1 Photo',
  'multi-1-per-page': '1 / Page',
  'full-sheet': 'Full Sheet',
  '2-top-bottom': '2 Top / Bottom',
  '2-left-right': '2 Side / Side',
  '4-grid': '4 Grid (2×2)',
  'custom-grid': 'Custom Grid',
};

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Exact WYSIWYG slot canvas matching 300 DPI PDF export (crisp #000000 borders hugging fitted photo + Fixed A4 spacing).
 */
function SlotPreviewCanvas({
  imageUrl,
  width,
  height,
  slotCfg,
  drawBorder,
  isBw,
}: {
  imageUrl: string;
  width: number;
  height: number;
  slotCfg: PhotoSlotConfig;
  drawBorder: boolean;
  isBw: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let active = true;
    const canvas = canvasRef.current;
    if (!canvas || !imageUrl) return;

    loadHtmlImage(imageUrl)
      .then((img) => {
        if (!active || !canvasRef.current) return;
        const c = canvasRef.current;
        const targetW = Math.max(120, Math.min(860, Math.round(width)));
        const targetH = Math.max(120, Math.min(960, Math.round(height)));
        c.width = targetW;
        c.height = targetH;
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.clearRect(0, 0, targetW, targetH);
        drawSlotOnCanvas(
          ctx,
          img,
          { x: 0, y: 0, w: targetW, h: targetH },
          slotCfg,
          drawBorder,
          isBw,
          false
        );
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [imageUrl, width, height, slotCfg.fit, slotCfg.rotation, slotCfg.zoom, drawBorder, isBw]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        width: '100%',
        height: '100%',
        display: 'block',
        pointerEvents: 'none',
      }}
    />
  );
}

function PhotoTool({
  go,
  initialLayout = '1',
}: {
  go: (screen: Screen) => void;
  initialLayout?: string;
}) {
  const addFile = useBasket((s) => s.addFile);
  const cfg = useShopConfig((s) => s.config);
  const cfgRates = (cfg?.rates as any) || {};

  const bwRate: number = cfgRates.bw ?? 1.5;
  const colourRate: number = cfgRates.colour ?? cfgRates.color ?? 8.0;

  const isBwAvail =
    cfg?.services?.document_bw?.available !== false &&
    cfg?.services?.bw?.available !== false;
  const isColourAvail =
    cfg?.services?.document_colour?.available !== false &&
    cfg?.services?.colour?.available !== false;

  const [images, setImages] = useState<UploadedPhotoItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const addMoreInputRef = useRef<HTMLInputElement | null>(null);

  const [preset, setPreset] = useState<PhotoPresetId>(() => normalizeInitialPreset(initialLayout));
  const [customRows, setCustomRows] = useState(2);
  const [customColumns, setCustomColumns] = useState(2);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedSlotOnPage, setSelectedSlotOnPage] = useState(0);
  const [activePassportIdx, setActivePassportIdx] = useState(0);
  const [slotConfigs, setSlotConfigs] = useState<Record<number, PhotoSlotConfig>>({});

  // Auto-Adjust state for 4x6 Passport mode
  const [autoAdjust, setAutoAdjust] = useState(true);
  const [passportSheet, setPassportSheet] = useState<PassportProcessResult | null>(null);
  const [isProcessingPassport, setIsProcessingPassport] = useState(false);

  // Default to Full Color
  const [copies, setCopies] = useState(1);
  const [colorMode, setColorMode] = useState<'bw' | 'colour'>(() => (isColourAvail ? 'colour' : 'bw'));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);

  useEffect(() => {
    if (!isColourAvail && colorMode === 'colour' && isBwAvail) {
      setColorMode('bw');
    } else if (!isBwAvail && colorMode === 'bw' && isColourAvail) {
      setColorMode('colour');
    }
  }, [isBwAvail, isColourAvail, colorMode]);

  const isPassport4x6 = preset === 'passport-8';
  const activePassportPhoto = images[activePassportIdx] || images[0] || null;
  const passportRotation = slotConfigs[0]?.rotation || 0;

  // Render genuine 1200x1800 px 300 DPI 4x6 Passport sheet whenever photo/settings change
  useEffect(() => {
    if (!isPassport4x6 || !activePassportPhoto) {
      setPassportSheet(null);
      return;
    }
    let cancelled = false;
    setIsProcessingPassport(true);
    generatePassport4x6Sheet(activePassportPhoto.url, {
      manualRotationDeg: passportRotation,
      isBw: colorMode === 'bw',
      autoAdjust,
    })
      .then((res) => {
        if (!cancelled) {
          setPassportSheet(res);
          setIsProcessingPassport(false);
        }
      })
      .catch(() => {
        if (!cancelled) setIsProcessingPassport(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isPassport4x6, activePassportPhoto?.url, passportRotation, colorMode, autoAdjust]);

  const baseGeom = useMemo(
    () => computeSheetGeometry(preset, customRows, customColumns),
    [preset, customRows, customColumns]
  );

  // Per-page A4 orientation matching the active page's photo (for non-4x6 modes)
  const leadGlobalSlot = (currentPage - 1) * baseGeom.slotsPerPage;
  const leadImgIdx = resolveSlotImageIndex(preset, leadGlobalSlot, images.length);
  const leadImg = leadImgIdx !== null ? images[leadImgIdx] : undefined;
  const leadAspect = useMemo(() => {
    if (!leadImg) return undefined;
    const isRot90 = Math.abs((slotConfigs[leadGlobalSlot]?.rotation || 0) % 180) === 90;
    return isRot90 ? 1 / Math.max(0.1, leadImg.aspect) : leadImg.aspect;
  }, [leadImg, leadGlobalSlot, slotConfigs]);

  const geom = useMemo(
    () => computeSheetGeometry(preset, customRows, customColumns, leadAspect),
    [preset, customRows, customColumns, leadAspect]
  );

  const totalPages = useMemo(
    () => computeTotalPages(preset, images.length, customRows, customColumns),
    [preset, images.length, customRows, customColumns]
  );

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(Math.max(1, totalPages));
    }
  }, [totalPages, currentPage]);

  useEffect(() => {
    if (selectedSlotOnPage >= geom.slotsPerPage) {
      setSelectedSlotOnPage(0);
    }
  }, [geom.slotsPerPage, selectedSlotOnPage]);

  useEffect(() => {
    if (activePassportIdx >= images.length) {
      setActivePassportIdx(0);
    }
  }, [images.length, activePassportIdx]);

  const activeGlobalSlot = isPassport4x6 ? 0 : (currentPage - 1) * geom.slotsPerPage + selectedSlotOnPage;
  const activeSlotCfg: PhotoSlotConfig = {
    ...DEFAULT_SLOT_CONFIG,
    ...(slotConfigs[activeGlobalSlot] || {}),
  };
  const activeSlotImgIdx = isPassport4x6
    ? activePassportIdx
    : resolveSlotImageIndex(preset, activeGlobalSlot, images.length);
  const activeSlotImage = activeSlotImgIdx !== null ? images[activeSlotImgIdx] : null;

  const updateActiveSlot = (patch: Partial<PhotoSlotConfig>) => {
    setSlotConfigs((prev) => ({
      ...prev,
      [activeGlobalSlot]: {
        ...DEFAULT_SLOT_CONFIG,
        ...(prev[activeGlobalSlot] || {}),
        ...patch,
      },
    }));
  };

  const ingestFiles = async (fileList: FileList | File[], append: boolean) => {
    const picked = Array.from(fileList || []).filter((f) => {
      const lower = f.name.toLowerCase();
      return f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(lower);
    });

    if (picked.length === 0) {
      notify('Please select JPG, PNG, or WEBP image files');
      return;
    }

    const added: UploadedPhotoItem[] = [];
    for (const file of picked) {
      let url = '';
      try {
        url = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('Failed to read image'));
          reader.readAsDataURL(file);
        });
      } catch {
        url = URL.createObjectURL(file);
      }

      let aspect = 1;
      try {
        const imgEl = await loadHtmlImage(url);
        aspect = imgEl.naturalWidth / Math.max(1, imgEl.naturalHeight);
      } catch {
        aspect = 1;
      }

      added.push({
        id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name,
        sizeBytes: file.size,
        url,
        aspect,
      });
    }

    const nextCount = (append ? images.length : 0) + added.length;
    setImages((prev) => (append ? [...prev, ...added] : added));
    if (!append) {
      setSlotConfigs({});
      setCurrentPage(1);
      setSelectedSlotOnPage(0);
      setActivePassportIdx(0);
    }
    if (nextCount > 1 && preset === '1-photo-1-page') {
      setPreset('multi-1-per-page');
    }
    notify(`${added.length} image${added.length > 1 ? 's' : ''} ready`);
  };

  const swapImage = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= images.length) return;
    setImages((prev) => {
      const next = [...prev];
      const tmp = next[idx];
      next[idx] = next[nextIdx];
      next[nextIdx] = tmp;
      return next;
    });
  };

  const deleteImageAt = (idx: number) => {
    setImages((prev) => prev.filter((_, i) => i !== idx));
  };

  const resetAll = () => {
    setImages([]);
    setSlotConfigs({});
    setCurrentPage(1);
    setSelectedSlotOnPage(0);
    setActivePassportIdx(0);
    setPassportSheet(null);
  };

  const focusUploadedPhoto = (idx: number) => {
    if (isPassport4x6) {
      setActivePassportIdx(idx);
      return;
    }
    if (preset === '1-photo-1-page' || preset === 'full-sheet') {
      setCurrentPage(1);
      setSelectedSlotOnPage(0);
      return;
    }
    const targetPage = Math.floor(idx / geom.slotsPerPage) + 1;
    const targetSlot = idx % geom.slotsPerPage;
    setCurrentPage(Math.max(1, Math.min(totalPages, targetPage)));
    setSelectedSlotOnPage(targetSlot);
  };

  const effectivePagesCount = images.length > 0 ? totalPages : 0;
  const activeUnitPageRate = colorMode === 'bw' ? bwRate : colourRate;
  const estimatedTotal = Math.round(effectivePagesCount * copies * activeUnitPageRate * 100) / 100;

  const orderedImagesForExport = useMemo(() => {
    if (!isPassport4x6 || !activePassportPhoto) return images;
    return [activePassportPhoto];
  }, [isPassport4x6, activePassportPhoto, images]);

  const handleDownloadSheet = async (format: 'jpg' | 'png') => {
    if (images.length === 0) return;

    if (isPassport4x6 && passportSheet) {
      const blob = format === 'jpg' ? passportSheet.jpgBlob : passportSheet.pngBlob;
      triggerBlobDownload(blob, `Passport_4x6_300DPI.${format}`);
      notify(`Downloaded 4×6 300 DPI ${format.toUpperCase()} (${passportSheet.widthPx}×${passportSheet.heightPx}px)`);
      return;
    }

    setIsDownloading(true);
    try {
      const res = await generateMultiPagePhotoPdf({
        images: orderedImagesForExport,
        preset,
        customRows,
        customCols: customColumns,
        colorMode,
        slotConfigs,
        dpiScale: 1,
        autoAdjust,
      });
      const dataUrl = res.pageDataUrls[currentPage - 1] || res.previewDataUrl;
      if (!dataUrl) throw new Error('No sheet rendered');
      const img = await loadHtmlImage(dataUrl);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d')!.drawImage(img, 0, 0);
      const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Encode failed'))), mime, 0.95)
      );
      triggerBlobDownload(blob, `Photo_Sheet_P${currentPage}.${format}`);
      notify(`Downloaded ${format.toUpperCase()}`);
    } catch (err: any) {
      notify(err?.message || 'Could not export sheet');
    } finally {
      setIsDownloading(false);
    }
  };

  const handleContinue = async () => {
    if (images.length === 0) {
      notify('Upload at least one photo first');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await generateMultiPagePhotoPdf({
        images: orderedImagesForExport,
        preset,
        customRows,
        customCols: customColumns,
        colorMode,
        slotConfigs,
        dpiScale: 1,
        autoAdjust,
      });

      const uploaded = await api.uploadFile(result.file);
      const pFile = fileFromRaw(result.file);
      pFile.pages = result.totalPages;
      pFile.settings.copies = copies;
      pFile.settings.colorMode = colorMode;
      pFile.settings.sided = 'single';
      pFile.settings.paper = isPassport4x6 ? '4x6' : 'A4';
      pFile.settings.range = 'all';
      (pFile as any).isPhotoSheet = true;
      (pFile as any).perPagePhotoPricing = true;
      (pFile as any).photoLayout = result.layoutLabel;
      (pFile as any).pagePreviewUrls = result.pageDataUrls;
      (pFile as any).cloudId = uploaded.cloudId;

      rawFileMap.set(pFile.id, result.file);
      saveFileBlob(pFile.id, result.file).catch(() => {});

      addFile(pFile);
      notify(`${result.totalPages} photo sheet page${result.totalPages > 1 ? 's' : ''} added to basket`);
      go('basket');
    } catch (err: any) {
      notify(err?.message || 'Could not prepare photo print PDF');
    } finally {
      setIsSubmitting(false);
    }
  };

  const drawBorder = preset !== 'full-sheet';

  return (
    <div className="page photo-studio-simple">
      {/* ── TOP HEADER ────────────────────────────────────────────────────────── */}
      <header className="pss-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Brand />
          <div>
            <h1 style={{ fontSize: 18, fontWeight: 900, margin: 0, color: '#0b1020' }}>
              {isPassport4x6 ? '4×6 Passport Photos' : 'A4 Photos'}
            </h1>
            <small style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>
              Color ₹{colourRate.toFixed(2)}/pg · B&amp;W ₹{bwRate.toFixed(2)}/pg
            </small>
          </div>
        </div>

        <button
          type="button"
          className="ps-mode-switch-btn"
          onClick={() => go('entry')}
        >
          <Icon name="file" size={16} />
          <span>Print Document</span>
        </button>
      </header>

      {/* ── 1ST: UPLOAD & SIMPLE LAYOUT PICKER ─────────────────────────────────── */}
      <section className="ps-card">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/*,.heic,.heif"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files?.length) ingestFiles(e.target.files, images.length > 0);
            e.target.value = '';
          }}
        />
        <input
          ref={addMoreInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/*,.heic,.heif"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files?.length) ingestFiles(e.target.files, true);
            e.target.value = '';
          }}
        />

        <div
          role="button"
          tabIndex={0}
          className={`ps-dropzone ${isDragging ? 'dragging' : ''}`}
          style={{ minHeight: images.length > 0 ? 74 : 112 }}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) {
              ingestFiles(e.dataTransfer.files, images.length > 0);
            }
          }}
        >
          <Icon name="camera" size={24} />
          <div>
            <strong>
              {images.length === 0
                ? 'Tap or drag a portrait photo here'
                : `${images.length} photo${images.length > 1 ? 's' : ''} uploaded`}
            </strong>
            <small>
              {isPassport4x6
                ? 'Auto-centers face · Crops 35×45mm · 8 photos on 4×6 in (1200×1800 px)'
                : 'JPG, PNG, WEBP · Fits automatically on A4'}
            </small>
          </div>
        </div>

        {images.length > 0 && (
          <>
            <div className="ps-queue-toolbar" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="ps-btn-secondary"
                onClick={() => addMoreInputRef.current?.click()}
              >
                + Add More
              </button>
              <button
                type="button"
                className="ps-btn-danger-outline"
                onClick={resetAll}
              >
                Reset
              </button>
            </div>

            <div className="pss-thumb-strip" role="list" aria-label="Uploaded photos">
              {images.map((item, idx) => (
                <div
                  key={item.id}
                  role="listitem"
                  className="pss-thumb-chip"
                  onClick={() => focusUploadedPhoto(idx)}
                  style={{
                    cursor: 'pointer',
                    borderColor: isPassport4x6 && activePassportIdx === idx ? '#0b1020' : undefined,
                    background: isPassport4x6 && activePassportIdx === idx ? '#ecfccb' : undefined,
                  }}
                >
                  <span className="pss-thumb-idx">{idx + 1}</span>
                  <img src={item.url} alt={item.name} />
                  {images.length > 1 && (
                    <div className="pss-thumb-arrows" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        aria-label={`Move image ${idx + 1} up`}
                        disabled={idx === 0}
                        onClick={() => swapImage(idx, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        aria-label={`Move image ${idx + 1} down`}
                        disabled={idx === images.length - 1}
                        onClick={() => swapImage(idx, 1)}
                      >
                        ↓
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="pss-thumb-del"
                    aria-label={`Delete image ${idx + 1}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteImageAt(idx);
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Layout Selector Chips */}
        <div className="pss-layout-bar" role="radiogroup" aria-label="Page Layout">
          {ORDERED_PRESETS.map((id) => {
            const active = preset === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`pss-layout-chip ${active ? 'active' : ''}`}
                onClick={() => {
                  setPreset(id);
                  setCurrentPage(1);
                  setSelectedSlotOnPage(0);
                }}
              >
                {SIMPLE_PRESET_LABELS[id]}
              </button>
            );
          })}
        </div>

        {preset === 'custom-grid' && (
          <div className="ps-custom-grid-bar" style={{ marginTop: 10 }}>
            <div className="ps-stepper-group">
              <span>Rows</span>
              <div className="ps-stepper">
                <button type="button" onClick={() => setCustomRows((r) => Math.max(1, r - 1))}>−</button>
                <b>{customRows}</b>
                <button type="button" onClick={() => setCustomRows((r) => Math.min(8, r + 1))}>+</button>
              </div>
            </div>
            <div className="ps-stepper-group">
              <span>Cols</span>
              <div className="ps-stepper">
                <button type="button" onClick={() => setCustomColumns((c) => Math.max(1, c - 1))}>−</button>
                <b>{customColumns}</b>
                <button type="button" onClick={() => setCustomColumns((c) => Math.min(8, c + 1))}>+</button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ── 2ND: LIVE PRINT SHEET PREVIEW + AUTO-ADJUST & JPG/PNG DOWNLOAD ────── */}
      <section className="ps-card">
        <div className="ps-card-head" style={{ marginBottom: 10 }}>
          <h2>{isPassport4x6 ? '4×6 Print Sheet Preview' : 'A4 Print Preview'}</h2>
          <span className="ps-pill ps-pill-dark">
            {isPassport4x6
              ? '4×6 in (4R) · 1200×1800 px · 300 DPI'
              : totalPages > 1
                ? `Page ${currentPage} of ${totalPages}`
                : `${geom.slotsPerPage} ${geom.slotsPerPage === 1 ? 'Slot' : 'Slots'} · Fixed A4`}
          </span>
        </div>

        {isPassport4x6 && passportSheet && (
          <div style={{ marginBottom: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <span className="pss-auto-badge" data-testid="passport-auto-status">
              ✓ {autoAdjust
                ? `35×45mm Auto-Crop${passportSheet.straightenDeg !== 0 ? ` · ${passportSheet.straightenDeg > 0 ? '+' : ''}${passportSheet.straightenDeg}° Straightened` : ' · Straight'}${passportSheet.toneAdjusted ? ' · Balanced' : ''}`
                : 'Auto-Crop Off (35×45mm Center)'}
            </span>
          </div>
        )}

        <div className="ps-a4-stage">
          {isPassport4x6 ? (
            <div
              className="ps-a4-sheet"
              data-testid="live-4x6-sheet"
              style={{
                aspectRatio: '1200 / 1800',
                maxWidth: 340,
                display: 'grid',
                placeItems: 'center',
                background: '#ffffff',
              }}
            >
              {passportSheet ? (
                <img
                  src={passportSheet.sheetDataUrl}
                  alt="4x6 inch 300 DPI 8-photo Passport Sheet with cutting keylines"
                  data-testid="passport-4x6-img"
                  style={{ width: '100%', height: '100%', display: 'block', objectFit: 'contain' }}
                />
              ) : isProcessingPassport ? (
                <span style={{ fontSize: 12, fontWeight: 700, color: '#64748b' }}>
                  Auto-cropping 35×45mm passport sheet...
                </span>
              ) : (
                <div
                  style={{
                    width: '100%',
                    height: '100%',
                    padding: '6% 22%',
                    boxSizing: 'border-box',
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gridTemplateRows: 'repeat(4, 1fr)',
                    gap: '2.5% 4.5%',
                  }}
                >
                  {Array.from({ length: 8 }, (_, idx) => (
                    <div
                      key={idx}
                      style={{
                        border: '1.5px solid #000000',
                        display: 'grid',
                        placeItems: 'center',
                        fontSize: 10,
                        fontWeight: 700,
                        color: '#64748b',
                        background: '#f8fafc',
                      }}
                    >
                      35×45
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div
              className="ps-a4-sheet"
              data-testid="live-a4-sheet"
              style={{
                aspectRatio: geom.landscape ? '297 / 210' : '210 / 297',
                maxWidth: geom.landscape ? 420 : 340,
              }}
            >
              {geom.slotBoxes.map((box, sIdx) => {
                const globalSlotIdx = (currentPage - 1) * geom.slotsPerPage + sIdx;
                const sCfg: PhotoSlotConfig = {
                  ...DEFAULT_SLOT_CONFIG,
                  ...(slotConfigs[globalSlotIdx] || {}),
                };
                const imgIdx = resolveSlotImageIndex(preset, globalSlotIdx, images.length);
                const imgItem = imgIdx !== null ? images[imgIdx] : null;
                const isSelected = selectedSlotOnPage === sIdx && Boolean(imgItem);

                return (
                  <button
                    key={sIdx}
                    type="button"
                    onClick={() => imgItem && setSelectedSlotOnPage(sIdx)}
                    aria-label={imgItem ? `Select Photo Slot ${sIdx + 1}` : `Empty Slot ${sIdx + 1}`}
                    className={`pss-a4-cell ${isSelected ? 'selected' : ''}`}
                    style={{
                      left: `${box.xPct}%`,
                      top: `${box.yPct}%`,
                      width: `${box.wPct}%`,
                      height: `${box.hPct}%`,
                      border: !imgItem && drawBorder ? '1px dashed #cbd5e1' : 'none',
                      cursor: imgItem ? 'pointer' : 'default',
                    }}
                  >
                    {imgItem ? (
                      <SlotPreviewCanvas
                        imageUrl={imgItem.url}
                        width={Math.round((box.w / geom.canvasWidth) * (geom.landscape ? 850 : 600))}
                        height={Math.round((box.h / geom.canvasHeight) * (geom.landscape ? 600 : 850))}
                        slotCfg={sCfg}
                        drawBorder={drawBorder}
                        isBw={colorMode === 'bw'}
                      />
                    ) : (
                      <span className="ps-slot-placeholder" style={{ fontSize: 10 }}>
                        {sIdx + 1}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Quick Per-Photo Orientation / Auto-Crop Toolbar */}
        {activeSlotImage && (
          <div className="pss-slot-toolbar" aria-label="Selected photo quick edit">
            <span style={{ fontSize: 11, fontWeight: 800, color: '#0f172a' }}>
              {isPassport4x6
                ? `Photo ${(activeSlotImgIdx ?? 0) + 1} · 8 Copies (2×4)`
                : `Slot ${selectedSlotOnPage + 1} · Photo ${(activeSlotImgIdx ?? 0) + 1}`}
            </span>
            <div className="pss-slot-toolbar-actions">
              <button
                type="button"
                className="pss-mini-btn"
                onClick={() =>
                  updateActiveSlot({
                    rotation: (activeSlotCfg.rotation + 90) % 360,
                  })
                }
              >
                ↻ Rotate ({activeSlotCfg.rotation}°)
              </button>
              {isPassport4x6 ? (
                <button
                  type="button"
                  className={`pss-mini-btn ${autoAdjust ? 'active' : ''}`}
                  onClick={() => setAutoAdjust((v) => !v)}
                >
                  Auto-Adjust: {autoAdjust ? 'ON' : 'OFF'}
                </button>
              ) : (
                (['Fit', 'Fill'] as SlotFitMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`pss-mini-btn ${activeSlotCfg.fit === m ? 'active' : ''}`}
                    onClick={() => updateActiveSlot({ fit: m })}
                  >
                    {m}
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* Multi-page navigation for non-4x6 layouts */}
        {!isPassport4x6 && totalPages > 1 && (
          <div className="ps-page-nav" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="ps-btn-secondary"
              disabled={currentPage <= 1}
              onClick={() => {
                setCurrentPage((p) => Math.max(1, p - 1));
                setSelectedSlotOnPage(0);
              }}
            >
              ← Prev
            </button>
            <div className="ps-page-tabs">
              {Array.from({ length: totalPages }, (_, idx) => {
                const pNum = idx + 1;
                return (
                  <button
                    key={pNum}
                    type="button"
                    className={`ps-page-tab ${currentPage === pNum ? 'active' : ''}`}
                    onClick={() => {
                      setCurrentPage(pNum);
                      setSelectedSlotOnPage(0);
                    }}
                  >
                    Page {pNum}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="ps-btn-secondary"
              disabled={currentPage >= totalPages}
              onClick={() => {
                setCurrentPage((p) => Math.min(totalPages, p + 1));
                setSelectedSlotOnPage(0);
              }}
            >
              Next →
            </button>
          </div>
        )}

        {/* High-Res JPG & PNG Sheet Download Controls */}
        {images.length > 0 && (
          <div className="pss-download-row" aria-label="Download high resolution sheet">
            <button
              type="button"
              className="pss-dl-btn"
              disabled={isDownloading || (isPassport4x6 && !passportSheet)}
              onClick={() => handleDownloadSheet('jpg')}
            >
              ↓ Download JPG (300 DPI)
            </button>
            <button
              type="button"
              className="pss-dl-btn"
              disabled={isDownloading || (isPassport4x6 && !passportSheet)}
              onClick={() => handleDownloadSheet('png')}
            >
              ↓ Download PNG (300 DPI)
            </button>
          </div>
        )}
      </section>

      {/* ── DOWN: LIGHT SETTINGS (DEFAULT COLOUR) + CONTINUE BUTTON ─────────────── */}
      <section className="ps-card pss-bottom-card">
        <div className="pss-quick-row">
          <div className="ps-color-toggle" style={{ flex: 1 }}>
            <button
              type="button"
              disabled={!isColourAvail}
              className={colorMode === 'colour' ? 'active' : ''}
              style={{ minHeight: 46 }}
              onClick={() => setColorMode('colour')}
            >
              <strong>Full Color</strong>
              <small>₹{colourRate.toFixed(2)}/pg</small>
            </button>
            <button
              type="button"
              disabled={!isBwAvail}
              className={colorMode === 'bw' ? 'active' : ''}
              style={{ minHeight: 46 }}
              onClick={() => setColorMode('bw')}
            >
              <strong>Black &amp; White</strong>
              <small>₹{bwRate.toFixed(2)}/pg</small>
            </button>
          </div>

          <div className="ps-stepper" aria-label="Copies">
            <button
              type="button"
              aria-label="Decrease copies"
              onClick={() => setCopies((c) => Math.max(1, c - 1))}
            >
              −
            </button>
            <b data-testid="photo-copies-val">{copies}</b>
            <button
              type="button"
              aria-label="Increase copies"
              onClick={() => setCopies((c) => c + 1)}
            >
              +
            </button>
          </div>
        </div>

        <Button
          variant="primary"
          disabled={isSubmitting || images.length === 0}
          onClick={handleContinue}
        >
          {isSubmitting
            ? 'Preparing Print Sheet...'
            : images.length === 0
              ? 'Upload Photos to Continue'
              : `Continue · ₹${estimatedTotal.toFixed(2)}`}
        </Button>
      </section>
    </div>
  );
}

export default PhotoTool;
