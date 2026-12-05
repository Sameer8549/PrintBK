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
  'passport-8': 'Passport (8)',
  'multi-1-per-page': '1 / Page',
  'full-sheet': 'Full Sheet',
  '2-top-bottom': '2 Top / Bottom',
  '2-left-right': '2 Side / Side',
  '4-grid': '4 Grid (2×2)',
  'custom-grid': 'Custom Grid',
};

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
  }, [imageUrl, width, height, slotCfg.fit, slotCfg.rotation, slotCfg.zoom, drawBorder, isBw, autoRotateToCell]);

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
  const [slotConfigs, setSlotConfigs] = useState<Record<number, PhotoSlotConfig>>({});

  // Default to Full Color (never B&W unless colour printing is unavailable)
  const [copies, setCopies] = useState(1);
  const [colorMode, setColorMode] = useState<'bw' | 'colour'>(() => (isColourAvail ? 'colour' : 'bw'));
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isColourAvail && colorMode === 'colour' && isBwAvail) {
      setColorMode('bw');
    } else if (!isBwAvail && colorMode === 'bw' && isColourAvail) {
      setColorMode('colour');
    }
  }, [isBwAvail, isColourAvail, colorMode]);

  const baseGeom = useMemo(
    () => computeSheetGeometry(preset, customRows, customColumns),
    [preset, customRows, customColumns]
  );

  // Per-page orientation matching the active page's photo (respecting per-photo rotation)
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

  const activeGlobalSlot = (currentPage - 1) * geom.slotsPerPage + selectedSlotOnPage;
  const activeSlotCfg: PhotoSlotConfig = {
    ...DEFAULT_SLOT_CONFIG,
    ...(slotConfigs[activeGlobalSlot] || {}),
  };
  const activeSlotImgIdx = resolveSlotImageIndex(preset, activeGlobalSlot, images.length);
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
    }
    // When multiple images are uploaded onto initial single-photo mode, automatically paginate all images 1/Page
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
  };

  const focusUploadedPhoto = (idx: number) => {
    if (preset === 'passport-8' || preset === '1-photo-1-page' || preset === 'full-sheet') {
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

  const handleContinue = async () => {
    if (images.length === 0) {
      notify('Upload at least one photo first');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await generateMultiPagePhotoPdf({
        images,
        preset,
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
      pFile.settings.paper = 'A4';
      pFile.settings.range = 'all';
      (pFile as any).isPhotoSheet = true;
      (pFile as any).perPagePhotoPricing = true;
      (pFile as any).photoLayout = result.layoutLabel;
      (pFile as any).pagePreviewUrls = result.pageDataUrls;
      (pFile as any).cloudId = uploaded.cloudId;

      rawFileMap.set(pFile.id, result.file);
      saveFileBlob(pFile.id, result.file).catch(() => {});

      addFile(pFile);
      notify(`${result.totalPages} A4 page${result.totalPages > 1 ? 's' : ''} added to basket`);
      go('basket');
    } catch (err: any) {
      notify(err?.message || 'Could not prepare A4 photo PDF');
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
              A4 Photos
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
                ? 'Tap or drag photos here'
                : `${images.length} photo${images.length > 1 ? 's' : ''} uploaded`}
            </strong>
            <small>JPG, PNG, WEBP · Fits automatically on A4</small>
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
                  setCurrentPage(1);
                  setSelectedSlotOnPage(0);
                }}
              >
                {SIMPLE_PRESET_LABELS[p.id]}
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

      {/* ── 2ND: LIVE A4 PRINT PREVIEW + LIGHT PER-PHOTO ORIENTATION ───────────── */}
      <section className="ps-card">
        <div className="ps-card-head" style={{ marginBottom: 10 }}>
          <h2>A4 Print Preview</h2>
          <span className="ps-pill ps-pill-dark">
            {totalPages > 1 ? `Page ${currentPage} of ${totalPages}` : `${geom.slotsPerPage} ${geom.slotsPerPage === 1 ? 'Slot' : 'Slots'} · Fixed A4`}
          </span>
        </div>

        <div className="ps-a4-stage">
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
                      autoRotateToCell={preset === 'passport-8'}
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
        </div>

        {/* Quick Per-Photo Orientation & Fit Toolbar */}
        {activeSlotImage && (
          <div className="pss-slot-toolbar" aria-label="Selected photo quick edit">
            <span style={{ fontSize: 11, fontWeight: 800, color: '#0f172a' }}>
              Slot {selectedSlotOnPage + 1} · Photo {(activeSlotImgIdx ?? 0) + 1}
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
            ? 'Preparing A4 PDF...'
            : images.length === 0
              ? 'Upload Photos to Continue'
              : `Continue · ₹${estimatedTotal.toFixed(2)}`}
        </Button>
      </section>
    </div>
  );
}

export default PhotoTool;
