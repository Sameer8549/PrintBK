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

  const a4PhotoPrice = Number(shopRates.photoA4 ?? shopRates.photo4x6 ?? 30);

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
      label: "One photo per A4 sheet",
      price: a4PhotoPrice,
      ratio: "Auto"
    },
    "2": {
      slots: 2,
      className: "layout-two",
      label: "Two photos on A4",
      price: a4PhotoPrice,
      ratio: "Auto"
    },
    "4": {
      slots: 4,
      className: "layout-four",
      label: "Four photos on A4",
      price: a4PhotoPrice,
      ratio: "Auto"
    },
    "Custom": {
      slots: customSlots,
      className: "layout-custom",
      label: `${customColumns} × ${customRows} custom A4 grid`,
      price: a4PhotoPrice,
      ratio: ratio
    },
    "Passport 8-up": {
      slots: 8,
      className: "layout-passport",
      label: "8 passport photos on A4",
      price: a4PhotoPrice,
      ratio: "3:4"
    },
    "ID card": {
      slots: 2,
      className: "layout-id",
      label: "Front & back on A4 · 85.6 × 54 mm",
      price: a4PhotoPrice,
      ratio: "Card"
    },
    "Aadhaar": {
      slots: 2,
      className: "layout-aadhaar",
      label: "Front & back on A4 · exact size",
      price: a4PhotoPrice,
      ratio: "Card"
    },
    "Resume": {
      slots: 1,
      className: "layout-resume",
      label: "Full A4 photo sheet",
      price: a4PhotoPrice,
      ratio: "Auto"
    }
  };

  const config = layouts[layout] || layouts["1"];
  const finalPrice = colorMode === 'bw' ? Math.max(5, Math.round(config.price * 0.5)) : config.price;

  const selectLayout = (value: string) => {
    setLayout(value);
    setSelectedSlot(0);
    setFilledAll(true);
    setFit("Fit");
    setZoom(0);
    setRotation(0);
    setSlotScale(100);
    setPhotoOffset({
      x: 0,
      y: 0
    });
    setSlotTransforms({});
    if (layouts[value]?.ratio === "3:4") setRatio("3:4");
    else setRatio("Original");
    notify(`${layouts[value]?.label || value} selected · Default Fit mode`);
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

  // Always preview physical A4 substrate aspect (landscape A4 or portrait A4) based on uploaded photo orientation
  const primaryDim = slotDims[0] || slotDims[selectedSlot] || null;
  const primaryTr = slotTransforms[0] || {};
  const pRot = primaryTr.rotation ?? rotation;
  const isPrimaryRotatedQuarter = pRot === 90 || pRot === 270;
  const primaryEffRatio = primaryDim
    ? (isPrimaryRotatedQuarter ? primaryDim.height / primaryDim.width : primaryDim.width / primaryDim.height)
    : null;
  const isLandscapeA4Sheet = Boolean(
    primaryEffRatio && primaryEffRatio > 1.05 &&
    (layout === "1" || layout === "Resume" || layout === "2" || layout === "4" || layout === "Custom")
  );

  const adaptiveSheetStyle = useMemo((): React.CSSProperties => {
    const style: React.CSSProperties = {
      aspectRatio: isLandscapeA4Sheet ? "1.414" : "0.707",
    };
    if (layout === "Custom") {
      style.gridTemplateColumns = `repeat(${customColumns}, 1fr)`;
      style.gridTemplateRows = `repeat(${customRows}, 1fr)`;
    } else if (layout === "2" && isLandscapeA4Sheet) {
      style.gridTemplateColumns = "repeat(2, 1fr)";
      style.gridTemplateRows = "1fr";
    }
    return style;
  }, [isLandscapeA4Sheet, layout, customColumns, customRows]);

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
            const cellFit = slotTransforms[i]?.fit ?? fit;
            const cellRot = slotTransforms[i]?.rotation ?? rotation;
            const cellDim = slotDims[i] || slotDims[0] || null;
            const cellEffRatio = cellDim
              ? ((cellRot === 90 || cellRot === 270) ? cellDim.height / cellDim.width : cellDim.width / cellDim.height)
              : null;
            const ratioValueMap: Record<string, number> = { "3:4": 0.75, "1:1": 1, "4:5": 0.8 };
            const explicitAspect = ratioValueMap[cellRatio];

            let singleFrameSizing: React.CSSProperties = {};
            if ((layout === "1" || layout === "Resume") && !isCardLayout) {
              const targetAspect = explicitAspect || (cellFit === "Fit" && cellEffRatio ? Math.max(0.42, Math.min(2.35, cellEffRatio)) : 0);
              if (targetAspect > 0) {
                const a4SheetAspect = isLandscapeA4Sheet ? 1.414 : 0.707;
                singleFrameSizing = targetAspect >= a4SheetAspect
                  ? { width: "100%", height: "auto", aspectRatio: String(targetAspect), alignSelf: "center", justifySelf: "center" }
                  : { height: "100%", width: "auto", aspectRatio: String(targetAspect), alignSelf: "center", justifySelf: "center" };
              } else {
                singleFrameSizing = { width: "100%", height: "100%" };
              }
            }

            const slotRatioStyle: React.CSSProperties = {
              transform: `scale(${cellScale / 100})`,
              ...singleFrameSizing,
              ...(config.slots > 1 && !isCardLayout && explicitAspect ? {
                aspectRatio: String(explicitAspect),
                maxWidth: "100%",
                maxHeight: "100%",
                width: "auto",
                height: "auto",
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
        {config.slots > 1 && (
          <div>
            <label>Select cell <span>Editing Cell {selectedSlot + 1} of {config.slots}</span></label>
            <div className="chip-row" style={{ flexWrap: 'wrap' }}>
              {Array.from({ length: config.slots }, (_, cellIdx) => (
                <button
                  key={`cell-pick-${cellIdx}`}
                  type="button"
                  className={selectedSlot === cellIdx ? "active" : ""}
                  onClick={() => setSelectedSlot(cellIdx)}
                >
                  {isCardLayout ? (cellIdx === 0 ? "Front" : "Back") : `Cell ${cellIdx + 1}`}
                </button>
              ))}
            </div>
          </div>
        )}
        <div>
          <label>Crop ratio <span>Cell {selectedSlot + 1}</span></label>
          <div className="chip-row">
            {["Original", "3:4", "1:1"].map(value => (
              <button
                key={value}
                type="button"
                className={activeRatio === value ? "active" : ""}
                onClick={() => {
                  if (config.slots <= 1) setRatio(value);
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
              if (config.slots <= 1) setFit(v);
              if (v === "Fit") {
                if (config.slots <= 1) {
                  setZoom(0);
                  setPhotoOffset({ x: 0, y: 0 });
                }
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
              if (config.slots <= 1) setZoom(z);
              updateSelectedSlotTransform({ zoom: z });
            }}
          />
        </label>
        <div className="action-pair">
          <button
            type="button"
            onClick={() => {
              const nextRot = (activeRotation + 90) % 360;
              if (config.slots <= 1) setRotation(nextRot);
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
          <span>{layout ? `A4 Photo Sheet · ${config.slots} slot${config.slots !== 1 ? 's' : ''} · ${colorMode === 'bw' ? 'B&W' : 'Colour'}` : "Choose a layout"}</span>
          <b>₹{finalPrice}.00</b>
          <small>{colorMode === 'bw' ? "A4 50% B&W photo rate" : "Unified A4 photo print rate"}</small>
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
                notify("Generating Ultra HD 300 DPI A4 photo sheet…");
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
                name: `A4 Photo Sheet — ${config.label} (${colorMode === 'bw' ? 'B&W' : 'Colour'})`,
                size: targetFile?.size || 2048,
                type: 'jpg',
                pages: 1,
                colorPages: colorMode === 'bw' ? 0 : 1,
                colorDetection: 'done',
                settings: {
                  copies: 1,
                  colorMode: colorMode === 'bw' ? 'bw' : 'colour',
                  paper: 'A4',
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
