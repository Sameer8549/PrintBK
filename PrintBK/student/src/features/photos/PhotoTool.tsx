import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon, Brand, Button } from '../../components/ui';
import { Screen } from '../../lib/types';
import { notify } from '../../lib/store';
import { useBasket, fileFromRaw, rawFileMap } from '../../store/basket';
import { useShopConfig } from '../../store/shopConfig';
import { api } from '../../services/api';
import { saveFileBlob } from '../../lib/fileStorage';
import {
  DEFAULT_SLOT_CONFIG,
  PHOTO_LAYOUT_PRESETS,
  PhotoPaperSize,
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
  if (!initial || initial === '1') return '1-photo-1-page';
  if (PHOTO_LAYOUT_PRESETS.some((p) => p.id === initial)) return initial as PhotoPresetId;
  return '1-photo-1-page';
}

const SIMPLE_PRESET_LABELS: Record<PhotoPresetId, string> = {
  '1-photo-1-page': '1 Photo',
  'passport-8': 'Passport (4×2 · 8)',
  'multi-1-per-page': '1 / Page',
  '2-top-bottom': '2 Top / Bottom',
  '2-left-right': '2 Side / Side',
  '4-grid': '4 Grid (2×2)',
  'custom-grid': 'Custom Grid',
};

/**
 * Exact WYSIWYG slot canvas matching 300 DPI PDF export (crisp #000000 borders hugging fitted photo + pan/zoom/rotate).
 */
function SlotPreviewCanvas({
  imageUrl,
  width,
  height,
  slotCfg,
  drawBorder,
  isBw,
  autoRotateToCell,
}: {
  imageUrl: string;
  width: number;
  height: number;
  slotCfg: PhotoSlotConfig;
  drawBorder: boolean;
  isBw: boolean;
  autoRotateToCell: boolean;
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
          autoRotateToCell
        );
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [
    imageUrl,
    width,
    height,
    slotCfg.fit,
    slotCfg.rotation,
    slotCfg.zoom,
    slotCfg.offsetX,
    slotCfg.offsetY,
    drawBorder,
    isBw,
    autoRotateToCell,
  ]);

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
  const passportRate: number =
    typeof cfgRates.photoPassport === 'number' && cfgRates.photoPassport > 0
      ? cfgRates.photoPassport
      : 40;
  const passportBwRate: number = Math.max(5, Math.round(passportRate * 0.5));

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

  const [paperSize, setPaperSize] = useState<PhotoPaperSize>('4x6');
  const [preset, setPreset] = useState<PhotoPresetId>(() => normalizeInitialPreset(initialLayout));
  const [customRows, setCustomRows] = useState(2);
  const [customColumns, setCustomColumns] = useState(2);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedSlotOnPage, setSelectedSlotOnPage] = useState(0);
  const [slotConfigs, setSlotConfigs] = useState<Record<number, PhotoSlotConfig>>({});
  // Passport 4x2 (8 slots: rows 0..3 -> slots [0,1], [2,3], [4,5], [6,7])
  const [passportSlotImages, setPassportSlotImages] = useState<Record<number, number>>({});

  // Direct drag-to-crop gesture tracking on preview cells
  const panDragRef = useRef<{
    globalSlot: number;
    startX: number;
    startY: number;
    origOffsetX: number;
    origOffsetY: number;
    cellW: number;
    cellH: number;
    moved: boolean;
  } | null>(null);

  // Default to Full Color (never B&W unless colour printing is unavailable)
  const [copies, setCopies] = useState(1);
  const [colorMode, setColorMode] = useState<'bw' | 'colour'>(() => (isColourAvail ? 'colour' : 'bw'));
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (preset === 'passport-8' && paperSize !== '4x6') {
      setPaperSize('4x6');
    }
  }, [preset, paperSize]);

  useEffect(() => {
    if (!isColourAvail && colorMode === 'colour' && isBwAvail) {
      setColorMode('bw');
    } else if (!isBwAvail && colorMode === 'bw' && isColourAvail) {
      setColorMode('colour');
    }
  }, [isBwAvail, isColourAvail, colorMode]);

  const baseGeom = useMemo(
    () => computeSheetGeometry(preset, customRows, customColumns, undefined, paperSize),
    [preset, customRows, customColumns, paperSize]
  );

  // Per-page orientation matching the active page's photo (respecting per-photo rotation)
  const leadGlobalSlot = (currentPage - 1) * baseGeom.slotsPerPage;
  const leadImgIdx = resolveSlotImageIndex(preset, leadGlobalSlot, images.length, false, passportSlotImages);
  const leadImg = leadImgIdx !== null ? images[leadImgIdx] : undefined;
  const leadAspect = useMemo(() => {
    if (!leadImg) return undefined;
    const isRot90 = Math.abs((slotConfigs[leadGlobalSlot]?.rotation || 0) % 180) === 90;
    return isRot90 ? 1 / Math.max(0.1, leadImg.aspect) : leadImg.aspect;
  }, [leadImg, leadGlobalSlot, slotConfigs]);

  const geom = useMemo(
    () => computeSheetGeometry(preset, customRows, customColumns, leadAspect, paperSize),
    [preset, customRows, customColumns, leadAspect, paperSize]
  );

  const totalPages = useMemo(
    () => computeTotalPages(preset, images.length, customRows, customColumns, paperSize),
    [preset, images.length, customRows, customColumns, paperSize]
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

  const activeGlobalSlot = (currentPage - 1) * geom.slotsPerPage + selectedSlotOnPage;
  const activeSlotCfg: PhotoSlotConfig = {
    ...DEFAULT_SLOT_CONFIG,
    ...(slotConfigs[activeGlobalSlot] || {}),
  };
  const activeSlotImgIdx = resolveSlotImageIndex(preset, activeGlobalSlot, images.length, false, passportSlotImages);
  const activeSlotImage = activeSlotImgIdx !== null ? images[activeSlotImgIdx] : null;

  const updateSlotByGlobalIdx = (globalSlot: number, patch: Partial<PhotoSlotConfig>) => {
    const sourceImgIdx = resolveSlotImageIndex(preset, globalSlot, images.length, false, passportSlotImages);
    setSlotConfigs((prev) => {
      const merged: PhotoSlotConfig = {
        ...DEFAULT_SLOT_CONFIG,
        ...(prev[globalSlot] || {}),
        ...patch,
      };
      // In Passport (4×2) mode, cropping/zooming/rotating/panning one photo updates every slot sharing that photo on the sheet
      if (preset === 'passport-8' && sourceImgIdx !== null) {
        const next: Record<number, PhotoSlotConfig> = { ...prev, [globalSlot]: merged };
        const totalPossible = Math.max(8, images.length * 8);
        for (let s = 0; s < totalPossible; s++) {
          if (resolveSlotImageIndex(preset, s, images.length, false, passportSlotImages) === sourceImgIdx) {
            next[s] = merged;
          }
        }
        return next;
      }
      return {
        ...prev,
        [globalSlot]: merged,
      };
    });
  };

  const updateActiveSlot = (patch: Partial<PhotoSlotConfig>) => {
    updateSlotByGlobalIdx(activeGlobalSlot, patch);
  };

  const setPassportRowPhoto = (rowIdx: number, imgIdx: number) => {
    setPassportSlotImages((prev) => ({
      ...prev,
      [rowIdx * 2]: imgIdx,
      [rowIdx * 2 + 1]: imgIdx,
    }));
  };

  const applyPassportQuickSplit = (mode: 'all-1' | 'split-4-4' | 'mix-rows') => {
    if (images.length === 0) return;
    const next: Record<number, number> = {};
    for (let s = 0; s < 8; s++) {
      if (mode === 'all-1' || images.length === 1) {
        next[s] = 0;
      } else if (mode === 'split-4-4') {
        next[s] = s < 4 ? 0 : 1;
      } else {
        next[s] = Math.floor(s / 2) % images.length;
      }
    }
    setPassportSlotImages(next);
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
      setPassportSlotImages({});
      setCurrentPage(1);
      setSelectedSlotOnPage(0);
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
    setPassportSlotImages((prev) => {
      const next: Record<number, number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v === idx) next[Number(k)] = 0;
        else if (v > idx) next[Number(k)] = v - 1;
        else next[Number(k)] = v;
      }
      return next;
    });
  };

  const resetAll = () => {
    setImages([]);
    setSlotConfigs({});
    setPassportSlotImages({});
    setCurrentPage(1);
    setSelectedSlotOnPage(0);
  };

  const focusUploadedPhoto = (idx: number) => {
    if (preset === '1-photo-1-page') {
      setCurrentPage(1);
      setSelectedSlotOnPage(0);
      return;
    }
    if (preset === 'passport-8') {
      setCurrentPage(1);
      for (let s = 0; s < 8; s++) {
        if (resolveSlotImageIndex(preset, s, images.length, false, passportSlotImages) === idx) {
          setSelectedSlotOnPage(s);
          return;
        }
      }
      setSelectedSlotOnPage(0);
      return;
    }
    const targetPage = Math.floor(idx / geom.slotsPerPage) + 1;
    const targetSlot = idx % geom.slotsPerPage;
    setCurrentPage(Math.max(1, Math.min(totalPages, targetPage)));
    setSelectedSlotOnPage(targetSlot);
  };

  const isPassport = preset === 'passport-8';
  const effectivePagesCount = images.length > 0 ? totalPages : 0;
  const activeColorUnitRate = isPassport ? passportRate : colourRate;
  const activeBwUnitRate = isPassport ? passportBwRate : bwRate;
  const activeUnitPageRate = colorMode === 'bw' ? activeBwUnitRate : activeColorUnitRate;
  const estimatedTotal = Math.round(effectivePagesCount * copies * activeUnitPageRate * 100) / 100;

  const handleContinue = async () => {
    if (images.length === 0) {
      notify('Upload at least one photo first');
      return;
    }

    setIsSubmitting(true);
    try {
      const finalPaper: PhotoPaperSize = isPassport ? '4x6' : paperSize;
      const result = await generateMultiPagePhotoPdf({
        images,
        preset,
        paperSize: finalPaper,
        passportSlotImages,
        customRows,
        customCols: customColumns,
        colorMode,
        slotConfigs,
        dpiScale: 1,
      });

      const uploaded = await api.uploadFile(result.file);
      const pFile = fileFromRaw(result.file);
      pFile.pages = result.totalPages;
      pFile.settings.copies = copies;
      pFile.settings.colorMode = colorMode;
      pFile.settings.sided = 'single';
      pFile.settings.paper = finalPaper;
      (pFile.settings as any).photoSize = isPassport ? 'passport' : finalPaper;
      pFile.settings.range = 'all';
      (pFile as any).isPhotoSheet = true;
      (pFile as any).perPagePhotoPricing = !isPassport;
      (pFile as any).photoLayout = isPassport ? 'Passport 8-up' : result.layoutLabel;
      (pFile as any).pagePreviewUrls = result.pageDataUrls;
      (pFile as any).cloudId = uploaded.cloudId;

      rawFileMap.set(pFile.id, result.file);
      saveFileBlob(pFile.id, result.file).catch(() => {});

      addFile(pFile);
      const paperText = finalPaper === '4x6' ? '10×15 cm (4×6")' : 'A4';
      notify(`${result.totalPages} ${paperText} page${result.totalPages > 1 ? 's' : ''} added to basket`);
      go('basket');
    } catch (err: any) {
      notify(err?.message || 'Could not prepare photo PDF');
    } finally {
      setIsSubmitting(false);
    }
  };

  const effectiveUiPaper: PhotoPaperSize = isPassport ? '4x6' : paperSize;
  const paperLabel = effectiveUiPaper === '4x6' ? '10×15 cm (4×6")' : 'A4 Sheet';

  return (
    <div className="page photo-studio-simple">
      {/* ── TOP HEADER ────────────────────────────────────────────────────────── */}
      <header className="pss-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Brand />
          <div>
            <h1 style={{ fontSize: 18, fontWeight: 900, margin: 0, color: '#0b1020' }}>
              {isPassport ? 'Passport 10×15 cm (4×6")' : effectiveUiPaper === '4x6' ? '4×6 Photos' : 'A4 Photos'}
            </h1>
            <small style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>
              {isPassport
                ? `Passport 4×2 (8 on 4×6"): Color ₹${passportRate.toFixed(2)} · B&W ₹${passportBwRate.toFixed(2)}`
                : `Color ₹${colourRate.toFixed(2)}/pg · B&W ₹${bwRate.toFixed(2)}/pg`}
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

      {/* ── 1ST: UPLOAD, PAPER SIZE (4x6 | A4 — locked to 4x6 / 10x15cm for Passport) & LAYOUT PICKER ────────────────── */}
      <section className="ps-card">
        <div className="pss-paper-bar" role="radiogroup" aria-label="Paper Size">
          <span style={{ fontSize: 11, fontWeight: 800, color: '#475569' }}>Paper Size</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {(isPassport
              ? [{ id: '4x6' as PhotoPaperSize, label: '10×15 cm (4×6") Passport' }]
              : [
                  { id: '4x6' as PhotoPaperSize, label: '4×6 Photo (10×15 cm)' },
                  { id: 'A4' as PhotoPaperSize, label: 'A4 Sheet' },
                ]
            ).map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={effectiveUiPaper === p.id}
                className={`pss-paper-chip ${effectiveUiPaper === p.id ? 'active' : ''}`}
                onClick={() => setPaperSize(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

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
          style={{ minHeight: images.length > 0 ? 70 : 106, marginTop: 10 }}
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
                ? 'Tap or drag photos here'
                : `${images.length} photo${images.length > 1 ? 's' : ''} uploaded`}
            </strong>
            <small>JPG, PNG, WEBP · Fits automatically on {paperLabel}</small>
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
                  style={{ cursor: 'pointer' }}
                >
                  <span className="pss-thumb-idx">#{idx + 1}</span>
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

        {/* Layout Selector Chips (Full Sheet removed; replaced with Passport 4x2 rows) */}
        <div className="pss-layout-bar" role="radiogroup" aria-label="Page Layout">
          {PHOTO_LAYOUT_PRESETS.map((p) => {
            const active = preset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`pss-layout-chip ${active ? 'active' : ''}`}
                onClick={() => {
                  setPreset(p.id);
                  if (p.id === 'passport-8') setPaperSize('4x6');
                  setCurrentPage(1);
                  setSelectedSlotOnPage(0);
                }}
              >
                {SIMPLE_PRESET_LABELS[p.id]}
              </button>
            );
          })}
        </div>

        {/* Passport 4x2 (8) Row Assignment Controls (only in Passport 8 mode) */}
        {isPassport && images.length > 0 && (
          <div className="pss-passport-rows" aria-label="Passport 4x2 Row Photos">
            <div className="pss-passport-rows-head">
              <strong>4×2 Passport Rows (1 Sheet)</strong>
              {images.length > 1 ? (
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  <button type="button" className="pss-mini-btn" onClick={() => applyPassportQuickSplit('all-1')}>All #1</button>
                  <button type="button" className="pss-mini-btn" onClick={() => applyPassportQuickSplit('split-4-4')}>4 + 4 Split</button>
                  <button type="button" className="pss-mini-btn" onClick={() => applyPassportQuickSplit('mix-rows')}>Mix Rows</button>
                </div>
              ) : (
                <button
                  type="button"
                  className="pss-mini-btn"
                  onClick={() => addMoreInputRef.current?.click()}
                >
                  + Add Photo for Other Rows
                </button>
              )}
            </div>
            <div className="pss-passport-row-grid">
              {[0, 1, 2, 3].map((rowIdx) => {
                const slotA = rowIdx * 2;
                const currentImgIdx = resolveSlotImageIndex('passport-8', slotA, images.length, false, passportSlotImages) ?? 0;
                return (
                  <label key={rowIdx} className="pss-row-select-pill">
                    <span>Row {rowIdx + 1}</span>
                    <select
                      aria-label={`Row ${rowIdx + 1} photo`}
                      value={currentImgIdx}
                      onChange={(e) => setPassportRowPhoto(rowIdx, Number(e.target.value))}
                    >
                      {images.map((im, iIdx) => (
                        <option key={im.id} value={iIdx}>
                          Photo #{iIdx + 1}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              })}
            </div>
          </div>
        )}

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

      {/* ── 2ND: LIVE SHEET PREVIEW + DIRECT IN-IMAGE ZOOM & DRAG CROP IN EVERY GRID ─ */}
      <section className="ps-card">
        <div className="ps-card-head" style={{ marginBottom: 10 }}>
          <h2>{paperLabel} Preview</h2>
          <span className="ps-pill ps-pill-dark">
            {totalPages > 1 ? `Page ${currentPage} of ${totalPages}` : `${geom.slotsPerPage} ${geom.slotsPerPage === 1 ? 'Slot' : 'Slots'} · ${effectiveUiPaper === '4x6' ? '10×15 cm (4×6")' : 'A4'}`}
          </span>
        </div>

        <div className="ps-a4-stage">
          <div
            className="ps-a4-sheet"
            data-testid="live-a4-sheet"
            style={{
              aspectRatio: `${geom.canvasWidth} / ${geom.canvasHeight}`,
              maxWidth: geom.landscape ? 420 : 340,
            }}
          >
            {geom.slotBoxes.map((box, sIdx) => {
              const globalSlotIdx = (currentPage - 1) * geom.slotsPerPage + sIdx;
              const sCfg: PhotoSlotConfig = {
                ...DEFAULT_SLOT_CONFIG,
                ...(slotConfigs[globalSlotIdx] || {}),
              };
              const imgIdx = resolveSlotImageIndex(preset, globalSlotIdx, images.length, false, passportSlotImages);
              const imgItem = imgIdx !== null ? images[imgIdx] : null;
              const isSelected = selectedSlotOnPage === sIdx && Boolean(imgItem);

              return (
                <div
                  key={sIdx}
                  role="button"
                  tabIndex={0}
                  onClick={() => imgItem && setSelectedSlotOnPage(sIdx)}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && imgItem) setSelectedSlotOnPage(sIdx);
                  }}
                  onPointerDown={(e) => {
                    if (!imgItem) return;
                    setSelectedSlotOnPage(sIdx);
                    const rect = e.currentTarget.getBoundingClientRect();
                    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
                    panDragRef.current = {
                      globalSlot: globalSlotIdx,
                      startX: e.clientX,
                      startY: e.clientY,
                      origOffsetX: sCfg.offsetX ?? 0,
                      origOffsetY: sCfg.offsetY ?? 0,
                      cellW: Math.max(40, rect.width),
                      cellH: Math.max(40, rect.height),
                      moved: false,
                    };
                  }}
                  onPointerMove={(e) => {
                    const drag = panDragRef.current;
                    if (!drag || drag.globalSlot !== globalSlotIdx) return;
                    const dx = e.clientX - drag.startX;
                    const dy = e.clientY - drag.startY;
                    if (Math.hypot(dx, dy) > 3) drag.moved = true;
                    if (!drag.moved) return;
                    const nextX = Math.max(-1, Math.min(1, drag.origOffsetX + dx / (drag.cellW * 0.55)));
                    const nextY = Math.max(-1, Math.min(1, drag.origOffsetY + dy / (drag.cellH * 0.55)));
                    updateSlotByGlobalIdx(drag.globalSlot, {
                      offsetX: Number(nextX.toFixed(3)),
                      offsetY: Number(nextY.toFixed(3)),
                    });
                  }}
                  onPointerUp={() => {
                    panDragRef.current = null;
                  }}
                  onPointerCancel={() => {
                    panDragRef.current = null;
                  }}
                  aria-label={imgItem ? `Select and pan Photo Slot ${sIdx + 1}` : `Empty Slot ${sIdx + 1}`}
                  className={`pss-a4-cell ${isSelected ? 'selected' : ''}`}
                  style={{
                    left: `${box.xPct}%`,
                    top: `${box.yPct}%`,
                    width: `${box.wPct}%`,
                    height: `${box.hPct}%`,
                    border: !imgItem ? '1px dashed #cbd5e1' : 'none',
                    cursor: imgItem ? 'grab' : 'default',
                    touchAction: imgItem ? 'none' : 'auto',
                  }}
                >
                  {imgItem ? (
                    <SlotPreviewCanvas
                      imageUrl={imgItem.url}
                      width={Math.round((box.w / geom.canvasWidth) * (geom.landscape ? 850 : 600))}
                      height={Math.round((box.h / geom.canvasHeight) * (geom.landscape ? 600 : 850))}
                      slotCfg={sCfg}
                      drawBorder={true}
                      isBw={colorMode === 'bw'}
                      autoRotateToCell={false}
                    />
                  ) : (
                    <span className="ps-slot-placeholder" style={{ fontSize: 10 }}>
                      {sIdx + 1}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* In-Image Zoom & Crop Toolbar for Active Slot (Works in EVERY Grid) */}
        {activeSlotImage && (
          <div className="pss-slot-toolbar" aria-label="Selected photo crop and zoom">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, fontWeight: 800, color: '#0f172a' }}>
                Slot {selectedSlotOnPage + 1} · Photo #{(activeSlotImgIdx ?? 0) + 1}
                <small style={{ marginLeft: 6, fontWeight: 600, color: '#64748b' }}>Drag image above to move/crop</small>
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
                {(['Fit', 'Fill'] as SlotFitMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`pss-mini-btn ${activeSlotCfg.fit === m ? 'active' : ''}`}
                    onClick={() => updateActiveSlot({ fit: m })}
                  >
                    {m}
                  </button>
                ))}
                <button
                  type="button"
                  className="pss-mini-btn"
                  onClick={() =>
                    updateActiveSlot({
                      fit: 'Fit',
                      zoom: 100,
                      offsetX: 0,
                      offsetY: 0,
                      rotation: 0,
                    })
                  }
                >
                  Reset
                </button>
              </div>
            </div>

            <div className="pss-zoom-row">
              <span style={{ fontSize: 11, fontWeight: 800, color: '#0f172a', minWidth: 74 }}>
                Zoom {Math.round(activeSlotCfg.zoom ?? 100)}%
              </span>
              <button
                type="button"
                className="pss-zoom-step-btn"
                aria-label="Zoom out"
                onClick={() => updateActiveSlot({ zoom: Math.max(50, (activeSlotCfg.zoom ?? 100) - 15) })}
              >
                −
              </button>
              <input
                type="range"
                aria-label="Zoom level"
                min={50}
                max={300}
                step={5}
                value={activeSlotCfg.zoom ?? 100}
                onChange={(e) => updateActiveSlot({ zoom: Number(e.target.value) })}
                style={{ flex: 1, accentColor: '#0b1020' }}
              />
              <button
                type="button"
                className="pss-zoom-step-btn"
                aria-label="Zoom in"
                onClick={() => updateActiveSlot({ zoom: Math.min(300, (activeSlotCfg.zoom ?? 100) + 15) })}
              >
                +
              </button>
            </div>
          </div>
        )}

        {totalPages > 1 && (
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
              <small>₹{activeColorUnitRate.toFixed(2)}{isPassport ? '/sheet' : '/pg'}</small>
            </button>
            <button
              type="button"
              disabled={!isBwAvail}
              className={colorMode === 'bw' ? 'active' : ''}
              style={{ minHeight: 46 }}
              onClick={() => setColorMode('bw')}
            >
              <strong>Black &amp; White</strong>
              <small>₹{activeBwUnitRate.toFixed(2)}{isPassport ? '/sheet' : '/pg'}</small>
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
            ? `Preparing ${paperSize} PDF...`
            : images.length === 0
              ? 'Upload Photos to Continue'
              : `Continue · ₹${estimatedTotal.toFixed(2)}`}
        </Button>
      </section>
    </div>
  );
}

export default PhotoTool;
