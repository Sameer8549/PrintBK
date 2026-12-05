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
  NormalizedCropRect,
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
  width?: number;
  height?: number;
}

function normalizeInitialPreset(initial?: string): PhotoPresetId {
  if (!initial || initial === '1') return '1-photo-1-page';
  if (PHOTO_LAYOUT_PRESETS.some((p) => p.id === initial)) return initial as PhotoPresetId;
  return '1-photo-1-page';
}

/**
 * Lightweight live preview canvas per A4 slot sharing the exact drawSlotOnCanvas math
 * used during 300 DPI multi-page PDF export ("What You See Is What Prints").
 */
function SlotPreviewCanvas({
  imageUrl,
  width,
  height,
  config,
  isBw,
}: {
  imageUrl: string;
  width: number;
  height: number;
  config: PhotoSlotConfig;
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
        const targetW = Math.max(120, Math.min(720, Math.round(width)));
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
          config,
          false,
          isBw
        );
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [imageUrl, width, height, config.fit, config.rotation, config.zoom, config.crop.x, config.crop.y, config.crop.w, config.crop.h, isBw]);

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

/**
 * Visual Crop Modal for fine-tuning normalized crop rect per slot.
 */
function CropModal({
  imageUrl,
  initialCrop,
  onClose,
  onApply,
}: {
  imageUrl: string;
  initialCrop: NormalizedCropRect;
  onClose: () => void;
  onApply: (crop: NormalizedCropRect) => void;
}) {
  const [crop, setCrop] = useState<NormalizedCropRect>(() => ({ ...initialCrop }));

  const applyPresetRatio = (aspect: number | null) => {
    if (!aspect) {
      setCrop({ x: 0, y: 0, w: 1, h: 1 });
      return;
    }
    const img = new Image();
    img.onload = () => {
      const natAspect = img.naturalWidth / Math.max(1, img.naturalHeight);
      if (natAspect > aspect) {
        const w = Math.max(0.2, Math.min(1, aspect / natAspect));
        setCrop({ x: (1 - w) / 2, y: 0, w, h: 1 });
      } else {
        const h = Math.max(0.2, Math.min(1, natAspect / aspect));
        setCrop({ x: 0, y: (1 - h) / 2, w: 1, h });
      }
    };
    img.src = imageUrl;
  };

  const updateEdge = (patch: Partial<NormalizedCropRect>) => {
    setCrop((prev) => {
      const next = { ...prev, ...patch };
      next.w = Math.max(0.15, Math.min(1 - next.x, next.w));
      next.h = Math.max(0.15, Math.min(1 - next.y, next.h));
      next.x = Math.max(0, Math.min(1 - next.w, next.x));
      next.y = Math.max(0, Math.min(1 - next.h, next.y));
      return next;
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Crop Photo"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 120,
        background: 'rgba(11, 16, 32, 0.72)',
        display: 'grid',
        placeItems: 'center',
        padding: 16,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: 'min(480px, 100%)',
          maxHeight: '90vh',
          overflowY: 'auto',
          background: '#ffffff',
          border: '2px solid #0b1020',
          borderRadius: 16,
          padding: 18,
          boxShadow: '6px 6px 0 #0b1020',
          display: 'grid',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ fontSize: 16, color: '#0b1020' }}>Crop Slot Image</strong>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close crop modal"
            style={{
              width: 34,
              height: 34,
              borderRadius: 8,
              border: '1.5px solid #cbd5e1',
              background: '#f8fafc',
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            ×
          </button>
        </div>

        <div
          style={{
            position: 'relative',
            width: '100%',
            background: '#0f172a',
            borderRadius: 10,
            overflow: 'hidden',
            display: 'grid',
            placeItems: 'center',
            maxHeight: 300,
          }}
        >
          <div style={{ position: 'relative', display: 'inline-block', maxWidth: '100%', maxHeight: 300 }}>
            <img
              src={imageUrl}
              alt="Crop source"
              style={{
                display: 'block',
                maxWidth: '100%',
                maxHeight: 280,
                objectFit: 'contain',
                opacity: 0.45,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: `${crop.x * 100}%`,
                top: `${crop.y * 100}%`,
                width: `${crop.w * 100}%`,
                height: `${crop.h * 100}%`,
                border: '2.5px solid #d9ff3f',
                boxShadow: '0 0 0 9999px rgba(11,16,32,0.52)',
                boxSizing: 'border-box',
                pointerEvents: 'none',
              }}
            />
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <button type="button" onClick={() => applyPresetRatio(null)} style={cropChipBtnStyle}>
            Full (100%)
          </button>
          <button type="button" onClick={() => applyPresetRatio(1)} style={cropChipBtnStyle}>
            1:1 Square
          </button>
          <button type="button" onClick={() => applyPresetRatio(35 / 45)} style={cropChipBtnStyle}>
            Passport (35×45)
          </button>
          <button type="button" onClick={() => applyPresetRatio(3 / 4)} style={cropChipBtnStyle}>
            3:4 Portrait
          </button>
          <button type="button" onClick={() => applyPresetRatio(4 / 3)} style={cropChipBtnStyle}>
            4:3 Landscape
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, fontSize: 12 }}>
          <label style={{ display: 'grid', gap: 4, fontWeight: 600 }}>
            <span>Left Offset ({Math.round(crop.x * 100)}%)</span>
            <input
              type="range"
              min={0}
              max={80}
              value={Math.round(crop.x * 100)}
              onChange={(e) => updateEdge({ x: Number(e.target.value) / 100 })}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontWeight: 600 }}>
            <span>Top Offset ({Math.round(crop.y * 100)}%)</span>
            <input
              type="range"
              min={0}
              max={80}
              value={Math.round(crop.y * 100)}
              onChange={(e) => updateEdge({ y: Number(e.target.value) / 100 })}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontWeight: 600 }}>
            <span>Width ({Math.round(crop.w * 100)}%)</span>
            <input
              type="range"
              min={15}
              max={100}
              value={Math.round(crop.w * 100)}
              onChange={(e) => updateEdge({ w: Number(e.target.value) / 100 })}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontWeight: 600 }}>
            <span>Height ({Math.round(crop.h * 100)}%)</span>
            <input
              type="range"
              min={15}
              max={100}
              value={Math.round(crop.h * 100)}
              onChange={(e) => updateEdge({ h: Number(e.target.value) / 100 })}
            />
          </label>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: '10px 16px',
              borderRadius: 10,
              border: '1.5px solid #cbd5e1',
              background: '#ffffff',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onApply(crop)}
            style={{
              padding: '10px 18px',
              borderRadius: 10,
              border: '1.5px solid #0b1020',
              background: '#d9ff3f',
              color: '#0b1020',
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            Apply Crop
          </button>
        </div>
      </div>
    </div>
  );
}

const cropChipBtnStyle: React.CSSProperties = {
  padding: '6px 10px',
  borderRadius: 8,
  border: '1px solid #cbd5e1',
  background: '#f8fafc',
  fontSize: 11,
  fontWeight: 700,
  cursor: 'pointer',
};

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

  // Live rates synced with ShopConfig
  const bwSingleRate: number = cfgRates.bw ?? 1.5;
  const bwDoubleRate: number =
    cfgRates.duplex ??
    (cfgRates.doubleSideDiscount
      ? Number((bwSingleRate * (1 - cfgRates.doubleSideDiscount)).toFixed(2))
      : 0.85);
  const colourRate: number = cfgRates.colour ?? cfgRates.color ?? 8.0;

  const isBwAvail =
    cfg?.services?.document_bw?.available !== false &&
    cfg?.services?.bw?.available !== false;
  const isColourAvail =
    cfg?.services?.document_colour?.available !== false &&
    cfg?.services?.colour?.available !== false;

  // Section 2: Upload & Reorder Images state
  const [images, setImages] = useState<UploadedPhotoItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const addMoreInputRef = useRef<HTMLInputElement | null>(null);

  // Section 3: Page Layout Presets
  const [preset, setPreset] = useState<PhotoPresetId>(() => normalizeInitialPreset(initialLayout));
  const [customRows, setCustomRows] = useState(2);
  const [customColumns, setCustomColumns] = useState(2);

  // Section 4 & 5: Active page & active slot config
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedSlotOnPage, setSelectedSlotOnPage] = useState(0);
  const [slotConfigs, setSlotConfigs] = useState<Record<number, PhotoSlotConfig>>({});
  const [cropModalOpen, setCropModalOpen] = useState(false);

  // Section 6: Print Settings & Billing
  const [copies, setCopies] = useState(1);
  const [colorMode, setColorMode] = useState<'bw' | 'colour'>(() => (isBwAvail ? 'bw' : 'colour'));
  const [sided, setSided] = useState<'single' | 'double'>('single');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isBwAvail && colorMode === 'bw' && isColourAvail) {
      setColorMode('colour');
    } else if (!isColourAvail && colorMode === 'colour' && isBwAvail) {
      setColorMode('bw');
    }
  }, [isBwAvail, isColourAvail, colorMode]);

  const geom = useMemo(
    () => computeSheetGeometry(preset, customRows, customColumns),
    [preset, customRows, customColumns]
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
  const activeSlotConfig: PhotoSlotConfig = {
    ...DEFAULT_SLOT_CONFIG,
    ...(slotConfigs[activeGlobalSlot] || {}),
  };

  const activeSlotImgIdx = resolveSlotImageIndex(
    preset,
    activeGlobalSlot,
    images.length,
    activeSlotConfig.cleared
  );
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

  // Handle incoming photo files
  const ingestFiles = async (fileList: FileList | File[], append: boolean) => {
    const picked = Array.from(fileList || []).filter((f) => {
      const lower = f.name.toLowerCase();
      return (
        f.type.startsWith('image/') ||
        /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(lower)
      );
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

      added.push({
        id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name,
        sizeBytes: file.size,
        url,
      });
    }

    setImages((prev) => (append ? [...prev, ...added] : added));
    if (!append) {
      setSlotConfigs({});
      setCurrentPage(1);
      setSelectedSlotOnPage(0);
    }
    notify(`${added.length} image${added.length > 1 ? 's' : ''} added`);
  };

  const swapImagePosition = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= images.length) return;
    setImages((prev) => {
      const copy = [...prev];
      const temp = copy[idx];
      copy[idx] = copy[nextIdx];
      copy[nextIdx] = temp;
      return copy;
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
    notify('Cleared all uploaded images');
  };

  // Real-time billing calculation matching Rate Card
  const effectivePagesCount = images.length > 0 ? totalPages : 0;
  const activeUnitPageRate =
    colorMode === 'bw'
      ? sided === 'double'
        ? bwDoubleRate
        : bwSingleRate
      : colourRate;
  const estimatedTotal = Math.round(effectivePagesCount * copies * activeUnitPageRate * 100) / 100;

  const activePresetInfo = PHOTO_LAYOUT_PRESETS.find((p) => p.id === preset);
  const layoutSummaryLabel =
    preset === 'custom-grid'
      ? `Custom Grid (${geom.rows}×${geom.cols})`
      : activePresetInfo?.label || 'A4 Sheet';

  const handlePrintPhotos = async () => {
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
      pFile.settings.sided = sided;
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
      notify(`${result.totalPages} A4 sheet page${result.totalPages > 1 ? 's' : ''} added to basket`);
      go('basket');
    } catch (err: any) {
      notify(err?.message || 'Could not prepare A4 photo PDF');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="page photo-studio-page" style={{ maxWidth: 1080, margin: '0 auto', paddingBottom: 48 }}>
      {/* ── 1. HEADER & PRICING BAR ─────────────────────────────────────────────── */}
      <header className="ps-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Brand />
          <div>
            <div style={{ fontSize: 17, fontWeight: 900, letterSpacing: '-0.02em', color: '#0b1020' }}>
              A4 Photo Print Studio
            </div>
            <div style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>
              Fixed A4 Sheet · Multi-Page Grid · Exact WYSIWYG Print
            </div>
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

      {/* Rate Card Bar */}
      <section className="ps-rate-card" aria-label="Per-Page Rate Card">
        <div className="ps-rate-item">
          <span className="ps-rate-badge ps-rate-bw">BLACK &amp; WHITE</span>
          <strong>₹{bwSingleRate.toFixed(2)}/page</strong>
          <small>Single-sided · ₹{bwDoubleRate.toFixed(2)}/page (double-sided)</small>
        </div>
        <div className="ps-rate-divider" />
        <div className="ps-rate-item">
          <span className="ps-rate-badge ps-rate-color">FULL COLOR</span>
          <strong>₹{colourRate.toFixed(2)}/page</strong>
          <small>Both single and double-sided · Fixed A4</small>
        </div>
      </section>

      {/* Main Two-Column Studio Workspace */}
      <div className="ps-workspace-grid">
        {/* LEFT COLUMN: Controls (2, 3, 4, 6) */}
        <div className="ps-controls-col">
          {/* ── 2. UPLOAD & REORDER IMAGES ───────────────────────────────────────── */}
          <section className="ps-card">
            <div className="ps-card-head">
              <h2>1 · Upload &amp; Reorder Images</h2>
              <span className="ps-pill">
                {images.length} {images.length === 1 ? 'image' : 'images'} uploaded
              </span>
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
              <Icon name="camera" size={26} />
              <div>
                <strong>
                  {images.length === 0
                    ? 'Tap or drag JPG, PNG, or WEBP photos here'
                    : `${images.length} image${images.length > 1 ? 's' : ''} uploaded · Tap to add more`}
                </strong>
                <small>Multiple selection supported · High-DPI A4 print rendering</small>
              </div>
            </div>

            {images.length > 0 && (
              <>
                <div className="ps-queue-toolbar">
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
                    Reset All
                  </button>
                </div>

                <div className="ps-image-queue" role="list" aria-label="Uploaded image order">
                  {images.map((item, idx) => (
                    <div key={item.id} role="listitem" className="ps-queue-row">
                      <span className="ps-queue-num">{idx + 1}</span>
                      <img src={item.url} alt={item.name} className="ps-queue-thumb" />
                      <div className="ps-queue-meta">
                        <strong title={item.name}>{item.name}</strong>
                        <small>{Math.max(1, Math.round(item.sizeBytes / 1024))} KB · Slot {idx + 1}</small>
                      </div>
                      <div className="ps-queue-actions">
                        <button
                          type="button"
                          aria-label={`Move image ${idx + 1} up`}
                          disabled={idx === 0}
                          onClick={() => swapImagePosition(idx, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label={`Move image ${idx + 1} down`}
                          disabled={idx === images.length - 1}
                          onClick={() => swapImagePosition(idx, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="ps-del-btn"
                          aria-label={`Delete image ${idx + 1}`}
                          onClick={() => deleteImageAt(idx)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>

          {/* ── 3. PAGE LAYOUT PRESETS ───────────────────────────────────────────── */}
          <section className="ps-card">
            <div className="ps-card-head">
              <h2>2 · Page Layout Presets</h2>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <span className="ps-pill">{geom.slotsPerPage} {geom.slotsPerPage === 1 ? 'Slot' : 'Slots'} on Sheet</span>
                <span className="ps-pill ps-pill-dark">Page {currentPage} of {totalPages}</span>
              </div>
            </div>

            <div className="ps-preset-grid" role="radiogroup" aria-label="Page Layout Presets">
              {PHOTO_LAYOUT_PRESETS.map((p) => {
                const active = preset === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`ps-preset-btn ${active ? 'active' : ''}`}
                    onClick={() => {
                      setPreset(p.id);
                      setCurrentPage(1);
                      setSelectedSlotOnPage(0);
                    }}
                  >
                    <strong>{p.label}</strong>
                    <small>{p.shortDesc}</small>
                  </button>
                );
              })}
            </div>

            {preset === 'custom-grid' && (
              <div className="ps-custom-grid-bar">
                <div className="ps-stepper-group">
                  <span>Rows</span>
                  <div className="ps-stepper">
                    <button
                      type="button"
                      onClick={() => setCustomRows((r) => Math.max(1, r - 1))}
                    >
                      −
                    </button>
                    <b>{customRows}</b>
                    <button
                      type="button"
                      onClick={() => setCustomRows((r) => Math.min(8, r + 1))}
                    >
                      +
                    </button>
                  </div>
                </div>
                <div className="ps-stepper-group">
                  <span>Columns</span>
                  <div className="ps-stepper">
                    <button
                      type="button"
                      onClick={() => setCustomColumns((c) => Math.max(1, c - 1))}
                    >
                      −
                    </button>
                    <b>{customColumns}</b>
                    <button
                      type="button"
                      onClick={() => setCustomColumns((c) => Math.min(8, c + 1))}
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* ── 4. INDIVIDUAL SLOT EDITING (CONFIGURE SLOT) ──────────────────────── */}
          <section className="ps-card">
            <div className="ps-card-head">
              <h2>3 · Configure Slot</h2>
              <span className="ps-pill">
                Editing Slot {selectedSlotOnPage + 1} (Page {currentPage})
              </span>
            </div>

            <div className="ps-slot-tabs" role="tablist" aria-label="Select Slot to Configure">
              {Array.from({ length: geom.slotsPerPage }, (_, idx) => {
                const gIdx = (currentPage - 1) * geom.slotsPerPage + idx;
                const sCfg = slotConfigs[gIdx];
                const isCleared = Boolean(sCfg?.cleared);
                return (
                  <button
                    key={idx}
                    type="button"
                    role="tab"
                    aria-selected={selectedSlotOnPage === idx}
                    className={`ps-slot-tab ${selectedSlotOnPage === idx ? 'active' : ''}`}
                    onClick={() => setSelectedSlotOnPage(idx)}
                  >
                    Slot {idx + 1}
                    {isCleared ? ' (Empty)' : ''}
                  </button>
                );
              })}
            </div>

            <div className="ps-slot-editor">
              {/* Fit Mode */}
              <div className="ps-control-row">
                <label className="ps-label">Fit Mode</label>
                <div className="ps-segmented-3">
                  {(['Fit', 'Fill', 'Stretch'] as SlotFitMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={activeSlotConfig.fit === mode ? 'active' : ''}
                      onClick={() => updateActiveSlot({ fit: mode, cleared: false })}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
                <small className="ps-hint">
                  {activeSlotConfig.fit === 'Fit'
                    ? 'Shows entire photo with no cut edges'
                    : activeSlotConfig.fit === 'Fill'
                      ? 'Zooms cleanly to fill the entire slot box'
                      : 'Stretches image to match slot proportions'}
                </small>
              </div>

              {/* Rotate & Crop */}
              <div className="ps-control-row">
                <label className="ps-label">Rotate &amp; Crop</label>
                <div className="ps-action-2">
                  <button
                    type="button"
                    className="ps-btn-secondary"
                    onClick={() =>
                      updateActiveSlot({
                        rotation: (activeSlotConfig.rotation + 90) % 360,
                        cleared: false,
                      })
                    }
                  >
                    ↻ Rotate ({activeSlotConfig.rotation}°)
                  </button>
                  <button
                    type="button"
                    className="ps-btn-secondary"
                    disabled={!activeSlotImage}
                    onClick={() => setCropModalOpen(true)}
                  >
                    ✂ Crop Image
                  </button>
                </div>
              </div>

              {/* Zoom Level (50% - 300%) */}
              <div className="ps-control-row">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <label className="ps-label" htmlFor="slot-zoom-slider">Zoom Level</label>
                  <strong style={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 13 }}>
                    {activeSlotConfig.zoom}%
                  </strong>
                </div>
                <input
                  id="slot-zoom-slider"
                  type="range"
                  min={50}
                  max={300}
                  step={5}
                  value={activeSlotConfig.zoom}
                  onChange={(e) => updateActiveSlot({ zoom: Number(e.target.value), cleared: false })}
                  style={{ width: '100%', accentColor: '#0b1020' }}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: '#64748b', fontWeight: 600 }}>
                  <span>50% (Zoom Out)</span>
                  <span>100% (Default)</span>
                  <span>300% (Max Zoom)</span>
                </div>
              </div>

              {/* Clear / Restore Slot */}
              <div className="ps-action-2">
                {activeSlotConfig.cleared ? (
                  <button
                    type="button"
                    className="ps-btn-secondary"
                    style={{ gridColumn: '1 / -1' }}
                    onClick={() => updateActiveSlot({ cleared: false })}
                  >
                    ↺ Restore Slot {selectedSlotOnPage + 1}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ps-btn-danger-outline"
                    style={{ gridColumn: '1 / -1' }}
                    onClick={() => updateActiveSlot({ cleared: true })}
                  >
                    Clear Slot {selectedSlotOnPage + 1} (keeps uploaded file)
                  </button>
                )}
              </div>
            </div>
          </section>

          {/* ── 6. PRINT SETTINGS, BILLING & PRIVACY ────────────────────────────── */}
          <section className="ps-card ps-billing-card">
            <div className="ps-card-head">
              <h2>4 · Print Settings &amp; Billing</h2>
              <span className="ps-pill">Fixed A4</span>
            </div>

            <div style={{ display: 'grid', gap: 14 }}>
              {/* Number of Copies */}
              <div className="ps-setting-flex">
                <div>
                  <strong style={{ fontSize: 13 }}>Number of Copies</strong>
                  <small style={{ display: 'block', fontSize: 11, color: '#64748b' }}>
                    Sets of all {totalPages} {totalPages === 1 ? 'page' : 'pages'}
                  </small>
                </div>
                <div className="ps-stepper">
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

              {/* Color Mode */}
              <div>
                <div className="ps-label" style={{ marginBottom: 6 }}>Color Mode</div>
                <div className="ps-color-toggle">
                  <button
                    type="button"
                    disabled={!isBwAvail}
                    className={colorMode === 'bw' ? 'active' : ''}
                    onClick={() => setColorMode('bw')}
                  >
                    <strong>Black &amp; White</strong>
                    <small>
                      {sided === 'double'
                        ? `₹${bwDoubleRate.toFixed(2)}/page (2-2)`
                        : `₹${bwSingleRate.toFixed(2)}/page`}
                    </small>
                  </button>
                  <button
                    type="button"
                    disabled={!isColourAvail}
                    className={colorMode === 'colour' ? 'active' : ''}
                    onClick={() => setColorMode('colour')}
                  >
                    <strong>Full Color</strong>
                    <small>₹{colourRate.toFixed(2)}/page</small>
                  </button>
                </div>
              </div>

              {/* Single vs Double sided */}
              <div>
                <div className="ps-label" style={{ marginBottom: 6 }}>Print Sides</div>
                <div className="ps-segmented-2">
                  <button
                    type="button"
                    className={sided === 'single' ? 'active' : ''}
                    onClick={() => setSided('single')}
                  >
                    1-1 Single-Sided
                  </button>
                  <button
                    type="button"
                    className={sided === 'double' ? 'active' : ''}
                    onClick={() => setSided('double')}
                  >
                    2-2 Double-Sided {colorMode === 'bw' ? `(₹${bwDoubleRate.toFixed(2)}/pg)` : ''}
                  </button>
                </div>
              </div>

              {/* Real-Time Estimated Total */}
              <div className="ps-total-box">
                <div>
                  <span style={{ fontSize: 11, fontWeight: 800, color: '#475569', letterSpacing: 0.6 }}>
                    ESTIMATED TOTAL
                  </span>
                  <div style={{ fontSize: 12, color: '#334155', fontWeight: 600, marginTop: 2 }}>
                    {images.length > 0
                      ? `(${effectivePagesCount} page${effectivePagesCount > 1 ? 's' : ''} × ${copies} ${copies > 1 ? 'copies' : 'copy'} × ₹${activeUnitPageRate.toFixed(2)}/page)`
                      : 'Upload photos to calculate bill'}
                  </div>
                </div>
                <strong className="ps-total-amount" data-testid="photo-estimated-total">
                  ₹{estimatedTotal.toFixed(2)}
                </strong>
              </div>

              {/* Print Action CTA */}
              <Button
                variant="primary"
                disabled={isSubmitting || images.length === 0}
                onClick={handlePrintPhotos}
              >
                {isSubmitting
                  ? 'Rendering 300 DPI A4 PDF...'
                  : images.length === 0
                    ? 'Upload Images to Continue'
                    : `Continue to Checkout · ₹${estimatedTotal.toFixed(2)}`}
              </Button>

              {/* Privacy line */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, fontSize: 11, color: '#16a34a', fontWeight: 600 }}>
                <Icon name="lock" size={14} />
                <span>What You See Is What Prints · Deleted 5 min after print</span>
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN: ── 5. LIVE A4 PRINT PREVIEW ───────────────────────────── */}
        <div className="ps-preview-col">
          <section className="ps-card ps-preview-sticky">
            <div className="ps-card-head">
              <div>
                <h2>Live A4 Print Preview</h2>
                <small style={{ color: '#64748b', fontSize: 11, fontWeight: 600 }}>
                  What You See Is What Prints · {layoutSummaryLabel}
                </small>
              </div>
              <span className="ps-pill">
                {colorMode === 'bw' ? 'Black & White' : 'Full Color'}
              </span>
            </div>

            {/* A4 Sheet Surface */}
            <div className="ps-a4-stage">
              <div
                className="ps-a4-sheet"
                data-testid="live-a4-sheet"
                style={{
                  aspectRatio: geom.landscape ? '297 / 210' : '210 / 297',
                  maxWidth: geom.landscape ? '100%' : 390,
                }}
              >
                {geom.slotBoxes.map((box, sIdx) => {
                  const globalSlotIdx = (currentPage - 1) * geom.slotsPerPage + sIdx;
                  const sCfg: PhotoSlotConfig = {
                    ...DEFAULT_SLOT_CONFIG,
                    ...(slotConfigs[globalSlotIdx] || {}),
                  };
                  const imgIdx = resolveSlotImageIndex(
                    preset,
                    globalSlotIdx,
                    images.length,
                    sCfg.cleared
                  );
                  const imgItem = imgIdx !== null ? images[imgIdx] : null;
                  const isSelected = selectedSlotOnPage === sIdx;

                  return (
                    <button
                      key={sIdx}
                      type="button"
                      onClick={() => setSelectedSlotOnPage(sIdx)}
                      title={`Select Slot ${sIdx + 1}`}
                      className={`ps-a4-slot ${isSelected ? 'selected' : ''} ${imgItem ? 'filled' : 'empty'}`}
                      style={{
                        left: `${box.xPct}%`,
                        top: `${box.yPct}%`,
                        width: `${box.wPct}%`,
                        height: `${box.hPct}%`,
                      }}
                    >
                      {imgItem ? (
                        <SlotPreviewCanvas
                          imageUrl={imgItem.url}
                          width={Math.round((box.w / geom.canvasWidth) * 600)}
                          height={Math.round((box.h / geom.canvasHeight) * 850)}
                          config={sCfg}
                          isBw={colorMode === 'bw'}
                        />
                      ) : (
                        <span className="ps-slot-placeholder">
                          Slot {sIdx + 1}
                          <small>{sCfg.cleared ? 'Cleared' : 'Empty'}</small>
                        </span>
                      )}
                      <span className="ps-slot-corner-tag">S{sIdx + 1}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Page Navigation (Prev Page / Page Tabs / Next Page) */}
            <div className="ps-page-nav" aria-label="A4 Sheet Page Navigation">
              <button
                type="button"
                className="ps-btn-secondary"
                disabled={currentPage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              >
                ← Prev Page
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
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              >
                Next Page →
              </button>
            </div>
          </section>
        </div>
      </div>

      {/* Crop Modal */}
      {cropModalOpen && activeSlotImage && (
        <CropModal
          imageUrl={activeSlotImage.url}
          initialCrop={activeSlotConfig.crop}
          onClose={() => setCropModalOpen(false)}
          onApply={(crop) => {
            updateActiveSlot({ crop, cleared: false });
            setCropModalOpen(false);
            notify(`Crop applied to Slot ${selectedSlotOnPage + 1}`);
          }}
        />
      )}
    </div>
  );
}

export default PhotoTool;
