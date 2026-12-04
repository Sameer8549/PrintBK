import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Icon, Brand, Topbar, Segmented, SheetShell, Button, Toggle, Stepper, Chip, ProgressPaperFeed, StatusChip, PriceBar, InlineWarning } from '../../components/ui';
import { Screen, Sheet } from '../../lib/types';
import { notify } from '../../lib/store';
import { useBasket, fileFromRaw, rawFileMap, type PrintFile } from '../../store/basket';
import { useShopConfig } from '../../store/shopConfig';
import { api } from '../../services/api';
import { generateUltraHdPhotoSheet } from '../../lib/photoSheet';
import { saveFileBlob } from '../../lib/fileStorage';

function PhotoTool({
  go,
  initialLayout = "1"
}: {
  go: (screen: Screen) => void;
  initialLayout?: string;
}) {
  const addService = useBasket(s => s.addService);
  const addFile = useBasket(s => s.addFile);
  const rawFileRef = React.useRef<File | null>(null);
  const secondaryFileRef = React.useRef<File | null>(null);
  const slotFilesRef = React.useRef<(File | null)[]>([]);
  const targetSlotRef = React.useRef<number | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [layout, setLayout] = useState<string>(initialLayout || "1");
  const [colorMode, setColorMode] = useState<'colour' | 'bw'>('colour');
  const [cloudId, setCloudId] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const uploadPromiseRef = useRef<Promise<{ cloudId: string }> | null>(null);

  const [ratio, setRatio] = useState("Original");
  const [fit, setFit] = useState("Fit");
  const [rotation, setRotation] = useState(0);
  const [zoom, setZoom] = useState(0);
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [filledAll, setFilledAll] = useState(true);
  const [photoSrc, setPhotoSrc] = useState("");
  const [slotPhotos, setSlotPhotos] = useState<string[]>([]);
  const [slotDims, setSlotDims] = useState<Record<number, { width: number; height: number }>>({});
  const [slotTransforms, setSlotTransforms] = useState<Record<number, {
    fit?: string;
    rotation?: number;
    zoom?: number;
    ratio?: string;
    offset?: { x: number; y: number };
    slotScale?: number;
  }>>({});
  const [cardPhotos, setCardPhotos] = useState<string[]>(["", ""]);
  const [customRows, setCustomRows] = useState(3);
  const [customColumns, setCustomColumns] = useState(3);
  const [photoOffset, setPhotoOffset] = useState({
    x: 0,
    y: 0
  });
  const [slotScale, setSlotScale] = useState(100);
  const photoInput = useRef<HTMLInputElement>(null);
  const dragState = useRef<{
    x: number;
    y: number;
    originX: number;
    originY: number;
  } | null>(null);
  const resizeState = useRef<{
    x: number;
    origin: number;
  } | null>(null);
  const isCardLayout = layout === "ID card" || layout === "Aadhaar";
  const customSlots = customRows * customColumns;

  const shopConfig = useShopConfig(s => s.config);
  const shopRates = (shopConfig?.rates as any) || {};
  const isPhotoAvail = shopConfig.services?.photos?.available !== false;

  const getLayoutBasePrice = (key: string, defaultVal: number) => {
    if (key === "Passport 8-up" && typeof shopRates.photoPassport === 'number') return shopRates.photoPassport;
    if (key === "4×6" && typeof shopRates.photo4x6 === 'number') return shopRates.photo4x6;
    if (key === "8×8 Square" && typeof shopRates.photo8x10 === 'number') return shopRates.photo8x10;
    if (key === "8×8 Square" && typeof shopRates.photo8x8 === 'number') return shopRates.photo8x8;
    if (shopRates.photoRates && typeof shopRates.photoRates[key] === 'number') return shopRates.photoRates[key];
    return defaultVal;
  };

  const layouts: Record<string, {
    slots: number;
    className: string;
    label: string;
    price: number;
    ratio: string;
  }> = {
    "1": {
      slots: 1,
      className: "layout-one",
      label: "Full-page photo",
      price: getLayoutBasePrice("1", 10),
      ratio: "Auto"
    },
    "2": {
      slots: 2,
      className: "layout-two",
      label: "Two large photos",
      price: getLayoutBasePrice("2", 15),
      ratio: "Auto"
    },
    "4": {
      slots: 4,
      className: "layout-four",
      label: "Four equal photos",
      price: getLayoutBasePrice("4", 20),
      ratio: "Auto"
    },
    "Custom": {
      slots: customSlots,
      className: "layout-custom",
      label: `${customColumns} × ${customRows} custom grid`,
      price: getLayoutBasePrice("Custom", 20) + customSlots * 3,
      ratio: ratio
    },
    "Passport 8-up": {
      slots: 8,
      className: "layout-passport",
      label: "35 × 45 mm passport",
      price: getLayoutBasePrice("Passport 8-up", 40),
      ratio: "3:4"
    },
    "4×6": {
      slots: 2,
      className: "layout-4x6",
      label: "Two 4 × 6 inch prints",
      price: getLayoutBasePrice("4×6", 30),
      ratio: "2:3"
    },
    "8×8 Square": {
      slots: 1,
      className: "layout-square",
      label: "8 × 8 inch Square (20 × 20 cm)",
      price: getLayoutBasePrice("8×8 Square", 30),
      ratio: "1:1"
    },
    "ID card": {
      slots: 2,
      className: "layout-id",
      label: "Front and back · 85.6 × 54 mm",
      price: getLayoutBasePrice("ID card", 20),
      ratio: "Card"
    },
    "Aadhaar": {
      slots: 2,
      className: "layout-aadhaar",
      label: "Front and back · exact size",
      price: getLayoutBasePrice("Aadhaar", 20),
      ratio: "Card"
    },
    "Resume": {
      slots: 1,
      className: "layout-resume",
      label: "One full A4 page",
      price: getLayoutBasePrice("Resume", 10),
      ratio: "Auto"
    }
  };

  const config = layouts[layout] || layouts["1"];
  const finalPrice = colorMode === 'bw' ? Math.max(5, Math.round(config.price * 0.5)) : config.price;

  const selectLayout = (value: string) => {
    setLayout(value);
    setSelectedSlot(0);
    setFilledAll(true);
    setSlotScale(100);
    setPhotoOffset({
      x: 0,
      y: 0
    });
    if (layouts[value]?.ratio === "3:4") setRatio("3:4");
    else setRatio("Original");
    notify(`${layouts[value]?.label || value} selected`);
  };

  const measureImageDims = (url: string, slotIdx: number) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setSlotDims(prev => ({
          ...prev,
          [slotIdx]: { width: img.naturalWidth, height: img.naturalHeight }
        }));
      }
    };
    img.src = url;
  };

  const openPhotoPickerForSlot = (slotIdx: number) => {
    targetSlotRef.current = slotIdx;
    setSelectedSlot(slotIdx);
    photoInput.current?.click();
  };

  const importPhotos = (fileList?: FileList | File[]) => {
    const incoming = fileList ? Array.from(fileList).filter(Boolean) : [];
    if (incoming.length === 0) return;

    const startSlot = targetSlotRef.current !== null ? targetSlotRef.current : selectedSlot;
    targetSlotRef.current = null;

    if (isCardLayout) {
      const file = incoming[0];
      const url = URL.createObjectURL(file);
      measureImageDims(url, startSlot);
      if (startSlot === 1) {
        secondaryFileRef.current = file;
      } else {
        rawFileRef.current = file;
      }
      slotFilesRef.current[startSlot] = file;
      setSlotPhotos(prev => {
        const next = [...prev];
        next[startSlot] = url;
        return next;
      });
      setCardPhotos(photos => photos.map((photo, index) => index === startSlot ? url : photo));
      notify(`${startSlot === 0 ? "Front" : "Back"} image added`);
      return;
    }

    const nextSlotPhotos = [...slotPhotos];
    const maxCap = Math.max(config.slots, startSlot + incoming.length, 24);
    incoming.forEach((f, idx) => {
      const targetIdx = incoming.length > 1
        ? (startSlot + idx) % maxCap
        : startSlot;
      const url = URL.createObjectURL(f);
      measureImageDims(url, targetIdx);
      slotFilesRef.current[targetIdx] = f;
      nextSlotPhotos[targetIdx] = url;
      if (targetIdx === 0 || !rawFileRef.current) {
        rawFileRef.current = f;
        setPhotoSrc(url);
      }
    });

    setSlotPhotos(nextSlotPhotos);
    if (incoming.length > 1) {
      setFilledAll(true);
      notify(
        config.slots === 1
          ? `${incoming.length} photos added (showing first · tap 2, 4 or Custom for grid)`
          : `${incoming.length} photos placed into cells`
      );
    } else {
      notify(config.slots > 1 ? `Photo placed in cell ${startSlot + 1}` : "Photo imported and fitted");
    }

    // Background warmup upload for first uploaded photo
    const firstFile = incoming[0];
    setIsUploading(true);
    const p = api.uploadFile(firstFile);
    uploadPromiseRef.current = p;
    p.then(res => {
      if (res?.cloudId) {
        setCloudId(res.cloudId);
      }
      setIsUploading(false);
    }).catch(err => {
      console.warn('Background photo upload warning:', err);
      setIsUploading(false);
    });
  };

  const activeSlotTr = slotTransforms[selectedSlot] || {};
  const activeFit = activeSlotTr.fit ?? fit;
  const activeRotation = activeSlotTr.rotation ?? rotation;
  const activeZoom = activeSlotTr.zoom ?? zoom;
  const activeRatio = activeSlotTr.ratio ?? ratio;
  const activeOffset = activeSlotTr.offset ?? photoOffset;
  const activeSlotScale = activeSlotTr.slotScale ?? slotScale;

  const updateSelectedSlotTransform = (patch: Partial<{
    fit: string;
    rotation: number;
    zoom: number;
    ratio: string;
    offset: { x: number; y: number };
    slotScale: number;
  }>) => {
    setSlotTransforms(prev => ({
      ...prev,
      [selectedSlot]: {
        ...(prev[selectedSlot] || {}),
        ...patch,
      }
    }));
  };

  const getSlotImageStyle = (slotIdx: number): React.CSSProperties => {
    const tr = slotTransforms[slotIdx] || {};
    const sFit = tr.fit ?? fit;
    const sOffset = tr.offset ?? photoOffset;
    const sZoom = tr.zoom ?? zoom;
    const sRot = tr.rotation ?? rotation;
    return {
      width: '100%',
      height: '100%',
      objectFit: sFit === "Fit" ? "contain" : sFit === "Fill" ? "cover" : "fill",
      transform: `translate(${sOffset.x}px, ${sOffset.y}px) scale(${1 + sZoom / 180}) rotate(${sRot}deg)`,
      filter: colorMode === 'bw' ? 'grayscale(100%) contrast(1.15)' : 'none',
      imageRendering: 'high-quality' as any,
      WebkitBackfaceVisibility: 'hidden',
      backfaceVisibility: 'hidden',
      transition: 'filter 0.2s ease, transform 0.12s ease',
    };
  };

  // Compute adaptive sheet aspect ratio so photo sheets fit natural portrait/landscape photos cleanly
  const adaptiveSheetStyle = useMemo((): React.CSSProperties | undefined => {
    const primaryDim = slotDims[0] || slotDims[selectedSlot] || null;
    const primaryTr = slotTransforms[0] || {};
    const pRot = primaryTr.rotation ?? rotation;
    const isRotatedQuarter = pRot === 90 || pRot === 270;
    const effRatio = primaryDim
      ? (isRotatedQuarter ? primaryDim.height / primaryDim.width : primaryDim.width / primaryDim.height)
      : null;
    const sRatio = primaryTr.ratio ?? ratio;
    const sFit = primaryTr.fit ?? fit;

    const style: React.CSSProperties = {};
    if (layout === "Custom") {
      style.gridTemplateColumns = `repeat(${customColumns}, 1fr)`;
      style.gridTemplateRows = `repeat(${customRows}, 1fr)`;
    }

    if (layout === "1" || layout === "Resume") {
      if (sRatio === "3:4") style.aspectRatio = "3 / 4";
      else if (sRatio === "1:1") style.aspectRatio = "1 / 1";
      else if (sRatio === "4:5") style.aspectRatio = "4 / 5";
      else if (sFit === "Fit" && effRatio) {
        style.aspectRatio = String(Math.max(0.42, Math.min(2.35, effRatio)));
      } else if (effRatio && effRatio > 1.05) {
        style.aspectRatio = "1.414";
      } else {
        style.aspectRatio = "0.707";
      }
    } else if (layout === "4×6" || layout === "4x6") {
      style.aspectRatio = effRatio && effRatio > 1.05 ? "1.5" : "0.667";
    } else if ((layout === "2" || layout === "4" || layout === "Custom") && effRatio && effRatio > 1.08) {
      style.aspectRatio = "1.414";
    }

    return Object.keys(style).length > 0 ? style : undefined;
  }, [slotDims, selectedSlot, slotTransforms, rotation, ratio, fit, layout, customColumns, customRows]);

  return (
    <main className="page has-dock photo-page">
      <Topbar title="Photo print" back onBack={() => go("entry")} />
      {!isPhotoAvail && (
        <div style={{ background: '#fef2f2', border: '1.5px solid #f87171', borderRadius: 8, padding: '10px 14px', margin: '8px 16px', color: '#991b1b', fontSize: 13, fontWeight: 700 }}>
          ⚠️ Photo printing is temporarily unavailable: {shopConfig.services?.photos?.reason || 'Service paused today by staff.'}
        </div>
      )}
      <input
        ref={photoInput}
        className="visually-hidden"
        type="file"
        multiple={!isCardLayout}
        accept="image/*,.jpg,.jpeg,.png,.webp,.heic,.heif"
        onChange={event => {
          if (event.target.files?.length) {
            importPhotos(event.target.files);
            event.target.value = '';
          }
        }}
      />
      <section className="photo-context">
        <div>
          <span className="kicker">A4 PHOTO SHEET</span>
          <h1>Place it once.<br />Or set each cell.</h1>
        </div>
        <button type="button" onClick={() => openPhotoPickerForSlot(selectedSlot)}>
          <Icon name="camera" />
          <span>
            {isCardLayout
              ? (cardPhotos[selectedSlot] ? "Replace image" : `Choose ${selectedSlot === 0 ? "front" : "back"}`)
              : (slotPhotos[selectedSlot] || (filledAll && photoSrc))
                ? (config.slots > 1 ? `Replace cell ${selectedSlot + 1}` : "Change photo")
                : (config.slots > 1 ? `Choose cell ${selectedSlot + 1}` : "Choose photo")}
            <small>{isUploading ? "Uploading in background…" : config.slots > 1 ? "Tap cell to set individual photo" : "JPG, PNG, WEBP, HEIC"}</small>
          </span>
        </button>
      </section>

      <div className="photo-preview">
        <div className="sheet-toolbar">
          <span>LIVE PREVIEW</span>
          <b>{config.slots} SLOT{config.slots > 1 ? "S" : ""}</b>
        </div>
        <div
          className={`photo-sheet ${config.className}`}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (e.dataTransfer?.files?.length) importPhotos(e.dataTransfer.files);
          }}
          style={adaptiveSheetStyle}
        >
          {Array.from({ length: config.slots }, (_, i) => {
            const explicitPhoto = isCardLayout ? cardPhotos[i] : slotPhotos[i];
            const slotPhoto = explicitPhoto || (!isCardLayout && filledAll ? (slotPhotos[0] || photoSrc) : "");
            const hasPhoto = Boolean(slotPhoto);
            const cellScale = slotTransforms[i]?.slotScale ?? (i === selectedSlot ? activeSlotScale : 100);
            const cellOffset = slotTransforms[i]?.offset ?? photoOffset;
            const cellRatio = slotTransforms[i]?.ratio ?? ratio;
            const slotRatioStyle: React.CSSProperties = {
              transform: `scale(${cellScale / 100})`,
              ...(config.slots > 1 && !isCardLayout && cellRatio && cellRatio !== "Original" ? {
                aspectRatio: cellRatio === "3:4" ? "3 / 4" : cellRatio === "1:1" ? "1 / 1" : cellRatio === "4:5" ? "4 / 5" : undefined,
                alignSelf: "center",
                justifySelf: "center",
              } : {}),
            };

            return (
              <div
                key={`photo-slot-${layout || "empty"}-${i}`}
                role="button"
                tabIndex={0}
                className={`photo-slot ${i === selectedSlot ? "selected" : ""} ${hasPhoto ? "filled" : "empty"}`}
                style={slotRatioStyle}
                onClick={() => {
                  setSelectedSlot(i);
                  if (!hasPhoto) {
                    openPhotoPickerForSlot(i);
                  }
                }}
                onKeyDown={event => event.key === "Enter" && setSelectedSlot(i)}
                onPointerDown={event => {
                  if (!hasPhoto) return;
                  setSelectedSlot(i);
                  event.currentTarget.setPointerCapture(event.pointerId);
                  dragState.current = {
                    x: event.clientX,
                    y: event.clientY,
                    originX: cellOffset.x,
                    originY: cellOffset.y
                  };
                }}
                onPointerMove={event => {
                  if (!dragState.current) return;
                  const nextOffset = {
                    x: Math.max(-45, Math.min(45, dragState.current.originX + event.clientX - dragState.current.x)),
                    y: Math.max(-45, Math.min(45, dragState.current.originY + event.clientY - dragState.current.y))
                  };
                  setSlotTransforms(prev => ({
                    ...prev,
                    [i]: { ...(prev[i] || {}), offset: nextOffset }
                  }));
                }}
                onPointerUp={() => {
                  dragState.current = null;
                }}
              >
                {slotPhoto && hasPhoto ? (
                  <img src={slotPhoto} alt={`Cell ${i + 1}`} style={getSlotImageStyle(i)} />
                ) : (
                  <span className="empty-slot" onClick={(e) => { e.stopPropagation(); openPhotoPickerForSlot(i); }}>
                    <strong>+</strong>
                    <small>{isCardLayout ? (i === 0 ? "Add front" : "Add back") : `Cell ${i + 1}`}</small>
                  </span>
                )}
                {i === selectedSlot && config.slots > 1 && hasPhoto && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openPhotoPickerForSlot(i);
                    }}
                    title={`Upload different photo for cell ${i + 1}`}
                    style={{
                      position: 'absolute',
                      top: 4,
                      left: 4,
                      zIndex: 8,
                      padding: '2px 6px',
                      borderRadius: 5,
                      border: 'none',
                      background: 'rgba(15, 23, 42, 0.85)',
                      color: '#fff',
                      fontSize: 9,
                      fontWeight: 800,
                      cursor: 'pointer'
                    }}
                  >
                    📷 Cell {i + 1}
                  </button>
                )}
                {i === selectedSlot && (
                  <span className="slot-handles" key={`slot-handles-${i}`}>
                    <i />
                    <b
                      className="resize-handle"
                      onPointerDown={event => {
                        event.stopPropagation();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        resizeState.current = {
                          x: event.clientX,
                          origin: activeSlotScale
                        };
                      }}
                      onPointerMove={event => {
                        if (resizeState.current) {
                          const nextScale = Math.max(72, Math.min(100, resizeState.current.origin + (event.clientX - resizeState.current.x) / 2));
                          setSlotScale(nextScale);
                          updateSelectedSlotTransform({ slotScale: nextScale });
                        }
                      }}
                      onPointerUp={event => {
                        event.stopPropagation();
                        resizeState.current = null;
                      }}
                    />
                  </span>
                )}
                {(layout === "ID card" || layout === "Aadhaar") && <em>{i === 0 ? "FRONT" : "BACK"}</em>}
              </div>
            );
          })}
        </div>
        <div className="sheet-caption">
          <span>A4 · {config.label} · {colorMode === 'bw' ? 'B&W' : 'Colour'}</span>
          <b>{ratio} crop</b>
        </div>
        <div className="edit-hint">Drag photo to reposition · pull lime corner to resize · tap empty slot to pick photo</div>
      </div>

      <div className="photo-section-title">
        <label>Print mode &amp; Color</label>
        <span>{colorMode === 'bw' ? '50% B&W Rate' : 'Full Colour'}</span>
      </div>
      <div style={{ margin: "0 0 16px" }}>
        <Segmented
          values={["Colour", "Black & White"]}
          selected={colorMode === 'colour' ? "Colour" : "Black & White"}
          onSelect={v => setColorMode(v === "Colour" ? 'colour' : 'bw')}
        />
      </div>

      <div className="photo-section-title">
        <label>Choose layout</label>
        <span>Exact print sizes</span>
      </div>
      <div className="layout-scroll">
        {Object.keys(layouts).map(value => (
          <button
            key={value}
            type="button"
            className={layout === value ? "active" : ""}
            onClick={() => selectLayout(value)}
          >
            <b>{value}</b>
            <small>{layouts[value].slots} slot{layouts[value].slots > 1 ? "s" : ""}</small>
          </button>
        ))}
      </div>

      {isCardLayout && (
        <div className="card-side-switch">
          <button type="button" className={selectedSlot === 0 ? "active" : ""} onClick={() => setSelectedSlot(0)}>
            <span>1</span><b>Front</b><small>{cardPhotos[0] ? "Image ready" : "Add image"}</small>
          </button>
          <button type="button" className={selectedSlot === 1 ? "active" : ""} onClick={() => setSelectedSlot(1)}>
            <span>2</span><b>Back</b><small>{cardPhotos[1] ? "Image ready" : "Add image"}</small>
          </button>
        </div>
      )}

      {layout === "Custom" && (
        <div className="custom-grid-controls">
          <div>
            <span><b>Columns</b><small>Across the page</small></span>
            <div className="stepper">
              <button type="button" onClick={() => setCustomColumns(Math.max(1, customColumns - 1))}>−</button>
              <b>{customColumns}</b>
              <button type="button" onClick={() => setCustomColumns(Math.min(4, customColumns + 1))}>+</button>
            </div>
          </div>
          <div>
            <span><b>Rows</b><small>Down the page</small></span>
            <div className="stepper">
              <button type="button" onClick={() => setCustomRows(Math.max(1, customRows - 1))}>−</button>
              <b>{customRows}</b>
              <button type="button" onClick={() => setCustomRows(Math.min(5, customRows + 1))}>+</button>
            </div>
          </div>
        </div>
      )}

      <div className="tool-panel">
        <div>
          <label>Crop ratio <span>Cell {selectedSlot + 1}</span></label>
          <div className="chip-row">
            {["Original", "3:4", "1:1"].map(value => (
              <button
                key={value}
                type="button"
                className={activeRatio === value ? "active" : ""}
                onClick={() => {
                  setRatio(value);
                  updateSelectedSlotTransform({ ratio: value });
                }}
              >
                {value}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label>Image fit <span>Cell {selectedSlot + 1}</span></label>
          <Segmented
            values={["Fit", "Fill", "Stretch"]}
            selected={activeFit}
            onSelect={v => {
              setFit(v);
              if (v === "Fit") {
                setZoom(0);
                setPhotoOffset({ x: 0, y: 0 });
                updateSelectedSlotTransform({ fit: v, zoom: 0, offset: { x: 0, y: 0 } });
              } else {
                updateSelectedSlotTransform({ fit: v });
              }
            }}
          />
        </div>
        <label className="zoom-control">
          <span>Zoom (Cell {selectedSlot + 1}) <b>{activeZoom}%</b></span>
          <input
            type="range"
            min="0"
            max="100"
            value={activeZoom}
            onChange={event => {
              const z = Number(event.target.value);
              setZoom(z);
              updateSelectedSlotTransform({ zoom: z });
            }}
          />
        </label>
        <div className="action-pair">
          <button
            type="button"
            onClick={() => {
              const nextRot = (activeRotation + 90) % 360;
              setRotation(nextRot);
              updateSelectedSlotTransform({ rotation: nextRot });
            }}
          >
            ↻ Rotate 90°
          </button>
          {isCardLayout ? (
            <button type="button" onClick={() => openPhotoPickerForSlot(selectedSlot)}>Replace {selectedSlot === 0 ? "front" : "back"}</button>
          ) : (
            <button
              type="button"
              onClick={() => openPhotoPickerForSlot(selectedSlot)}
            >
              {config.slots > 1 ? `Upload / Replace Cell ${selectedSlot + 1}` : "Change / Select multiple photos"}
            </button>
          )}
        </div>
        {slotPhotos.filter(Boolean).length > 1 && config.slots > 1 && !isCardLayout && (
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', marginBottom: 4 }}>
              SELECTED IMAGES (Tap to place in Cell {selectedSlot + 1}):
            </div>
            <div style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 4 }}>
              {slotPhotos.map((src, idx) => src ? (
                <button
                  key={`thumb-${idx}`}
                  type="button"
                  onClick={() => {
                    const chosenFile = slotFilesRef.current[idx] || null;
                    slotFilesRef.current[selectedSlot] = chosenFile;
                    setSlotPhotos(prev => {
                      const next = [...prev];
                      next[selectedSlot] = src;
                      return next;
                    });
                    notify(`Placed photo #${idx + 1} into Cell ${selectedSlot + 1}`);
                  }}
                  style={{
                    width: 42,
                    height: 42,
                    padding: 0,
                    borderRadius: 6,
                    overflow: 'hidden',
                    border: slotPhotos[selectedSlot] === src ? '2px solid #0f172a' : '1px solid #cbd5e1',
                    flexShrink: 0,
                    cursor: 'pointer'
                  }}
                >
                  <img src={src} alt={`Selected ${idx + 1}`} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                </button>
              ) : null)}
            </div>
          </div>
        )}
        {config.slots > 1 && !isCardLayout && (
          <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={filledAll ? "active" : ""}
              style={{ flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', background: filledAll ? '#0f172a' : '#fff', color: filledAll ? '#fff' : '#0f172a', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
              onClick={() => {
                setFilledAll(!filledAll);
                notify(filledAll ? "Individual cell mode: tap any cell to upload" : `Repeated to empty slots (${config.slots} total)`);
              }}
            >
              {filledAll ? "Repeat mode ON (tap to customize per cell)" : "Repeat photo across empty cells"}
            </button>
          </div>
        )}
      </div>

      <div className={`photo-safe-note ${!layout || (isCardLayout ? cardPhotos.some(photo => !photo) : !(photoSrc || slotPhotos.some(Boolean))) ? "pending" : ""}`}>
        <Icon name={!layout || (isCardLayout ? cardPhotos.some(photo => !photo) : !(photoSrc || slotPhotos.some(Boolean))) ? "camera" : "check"} />
        {isCardLayout && cardPhotos.some(photo => !photo)
          ? "Add both front and back to continue."
          : !(photoSrc || slotPhotos.some(Boolean))
          ? "Tap Choose photo or tap any empty cell to upload photo."
          : `Photo ready · ${colorMode === 'bw' ? 'Black & White' : 'Colour'} print verified.`}
      </div>

      <div className="bottom-dock">
        <div className="total-block">
          <span>{layout ? `1 A4 sheet · ${config.slots} slot${config.slots !== 1 ? 's' : ''} · ${colorMode === 'bw' ? 'B&W' : 'Colour'}` : "Choose a layout"}</span>
          <b>₹{finalPrice}.00</b>
          <small>{colorMode === 'bw' ? "50% B&W discount applied" : "Standard photo rate"}</small>
        </div>
        <button
          type="button"
          className="primary"
          disabled={!isPhotoAvail || isGenerating || (isCardLayout ? cardPhotos.some(photo => !photo) : !(photoSrc || slotPhotos.some(Boolean)))}
          onClick={async () => {
            if (!isPhotoAvail) {
              notify(shopConfig.services?.photos?.reason || 'Photo printing is currently unavailable.');
              return;
            }
            if (isGenerating) return;
            setIsGenerating(true);
            try {
              const fileId = crypto.randomUUID();
              const activeSlotFiles = slotFilesRef.current.slice(0, config.slots);
              const firstAvailableFile = rawFileRef.current || activeSlotFiles.find(Boolean) || null;
              let targetFile: File | null = firstAvailableFile;
              let finalPreviewUrl: string = photoSrc || slotPhotos.find(Boolean) || "";

              if (firstAvailableFile) {
                notify("Generating Ultra HD 300 DPI photo sheet…");
                try {
                  const hdResult = await generateUltraHdPhotoSheet({
                    primaryFile: firstAvailableFile,
                    secondaryFile: secondaryFileRef.current,
                    slotFiles: activeSlotFiles,
                    slotTransforms,
                    layout,
                    colorMode,
                    zoom,
                    rotation,
                    photoOffset,
                    fit,
                    ratio,
                    customRows,
                    customColumns,
                    slotScale,
                    filledAll
                  });
                  targetFile = hdResult.file;
                  finalPreviewUrl = hdResult.previewUrl;
                } catch (genErr) {
                  console.warn("Ultra HD generation error, falling back to original:", genErr);
                }
              }

              const pFile: PrintFile = {
                id: fileId,
                name: `Photo Sheet — ${config.label} (${colorMode === 'bw' ? 'B&W' : 'Colour'})`,
                size: targetFile?.size || 2048,
                type: 'jpg',
                pages: 1,
                colorPages: colorMode === 'bw' ? 0 : 1,
                colorDetection: 'done',
                settings: {
                  copies: 1,
                  colorMode: colorMode === 'bw' ? 'bw' : 'colour',
                  paper: (layout === '4×6' || layout === '4x6') ? '4x6' : 'A4',
                  sided: 'single',
                  orientation: 'auto',
                  nUp: 1,
                  layout: 'standard',
                  pageRotations: {},
                  booklet: false,
                  range: 'all',
                },
              };

              (pFile as any).isPhotoSheet = true;
              (pFile as any).photoLayout = layout;
              (pFile as any).photoUnitPrice = config.price; // Base layout rate before B&W calculation
              if (finalPreviewUrl) (pFile as any).previewUrl = finalPreviewUrl;

              if (targetFile) {
                rawFileMap.set(fileId, targetFile);
                saveFileBlob(fileId, targetFile).catch(() => {});
                try {
                  const uploadRes = await api.uploadFile(targetFile);
                  if (uploadRes?.cloudId) {
                    (pFile as any).cloudId = uploadRes.cloudId;
                  }
                } catch (err) {
                  console.warn("Ultra HD sheet upload warning:", err);
                }
              }

              useBasket.getState().addFile(pFile);

              notify(`${config.label} (${colorMode === 'bw' ? 'B&W' : 'Colour'}) added to basket`);
              go("basket");
            } finally {
              setIsGenerating(false);
            }
          }}
        >
          {isGenerating
            ? "Generating Ultra HD…"
            : !isPhotoAvail
            ? "Photo printing unavailable"
            : (isCardLayout && cardPhotos.some(photo => !photo) ? "Add front + back" : "Add photo sheet")}
        </button>
      </div>
    </main>
  );
}

export default PhotoTool;
