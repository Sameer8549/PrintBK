import React, { useState, useMemo, useEffect } from 'react';
import { Topbar } from '../../components/ui';
import { Screen } from '../../lib/types';
import { useBasket } from '../../store/basket';
import { layoutSheets, parsePageRange, type LayoutSheetsResult, type SheetLayout } from '@printbk/shared';
import { DocumentPageSlot } from './DocumentPageSlot';

function PrintPreview({
  go
}: {
  go: (screen: Screen) => void;
}) {
  const { files, activeFileId } = useBasket();
  
  // Default to activeFileId if present, else latest uploaded file
  const initialIndex = useMemo(() => {
    if (activeFileId) {
      const idx = files.findIndex(f => f.id === activeFileId);
      if (idx !== -1) return idx;
    }
    return Math.max(0, files.length - 1);
  }, [files, activeFileId]);

  const [selectedFileIdx, setSelectedFileIdx] = useState(initialIndex);
  const [currentSheetIdx, setCurrentSheetIdx] = useState(0);
  const [zoomLevel, setZoomLevel] = useState<number>(1);

  // Keep selectedFileIdx valid if files change
  useEffect(() => {
    if (selectedFileIdx >= files.length && files.length > 0) {
      setSelectedFileIdx(files.length - 1);
    }
  }, [files.length, selectedFileIdx]);

  const activeFile = files[selectedFileIdx] || files[0];

  // Derive layout sheets for the active file using the shared pure engine
  const layoutResult: LayoutSheetsResult = useMemo(() => {
    if (!activeFile) {
      return layoutSheets({ pages: [{ pageNumber: 1, width: 210, height: 297, rotation: 0 }] });
    }

    const s = activeFile.settings || ({} as any);
    const pageRotationsMap: Record<number, number> = {};
    if (s?.pageRotations) {
      Object.entries(s.pageRotations).forEach(([k, v]) => {
        pageRotationsMap[parseInt(k, 10)] = Number(v);
      });
    }

    // Use actual pageMetrics if extracted, or generate standard pages, then filter by custom range
    const rawTotal = activeFile.pageMetrics && activeFile.pageMetrics.length > 0
      ? activeFile.pageMetrics.length
      : (activeFile.pages || 1);
    const { pages: rangePageNums } = parsePageRange(s.range || 'all', rawTotal);
    const allowedSet = new Set(rangePageNums.length > 0 ? rangePageNums : Array.from({ length: rawTotal }, (_, i) => i + 1));

    const isPassportPreview = String(activeFile.photoLayout || '').toLowerCase().includes('passport');
    const is4x6Preview = isPassportPreview || String(s.paper || '').toLowerCase() === '4x6';

    const allInputPages = (activeFile.pageMetrics && activeFile.pageMetrics.length > 0)
      ? activeFile.pageMetrics.map(m => ({
          pageNumber: m.pageNumber,
          width: m.width,
          height: m.height,
          rotation: m.rotation || 0
        }))
      : Array.from({ length: activeFile.pages || 1 }, (_, i) => ({
          pageNumber: i + 1,
          width: is4x6Preview ? (isPassportPreview || s.orientation === 'landscape' ? 152.4 : 101.6) : 210,
          height: is4x6Preview ? (isPassportPreview || s.orientation === 'landscape' ? 101.6 : 152.4) : 297,
          rotation: 0
        }));

    const inputPages = allInputPages.filter(p => allowedSet.has(p.pageNumber));

    return layoutSheets({
      pages: inputPages.length > 0 ? inputPages : allInputPages,
      paper: (isPassportPreview ? '4x6' : (s.paper as any || 'A4')),
      nUp: (s.nUp || 1) as any,
      layout: (s.layout || (s.booklet ? 'booklet' : 'standard')) as any,
      sides: s.sided || 'single',
      orientation: isPassportPreview ? 'landscape' : (s.orientation || 'auto'),
      margins: (activeFile.isPhotoSheet || is4x6Preview) ? { top: 0, bottom: 0, left: 0, right: 0 } : undefined,
      pageRotations: pageRotationsMap,
      separatorPages: (activeFile as any).separatorPages || undefined,
      mergedSegments: (activeFile as any).mergedSegments || undefined,
    });
  }, [activeFile]);

  const sheets = layoutResult.sheets || [];
  const totalSheets = Math.max(1, sheets.length);
  const mergedSegments = ((activeFile as any)?.mergedSegments as Array<{ name: string; startPage: number; endPage: number; separatorPage?: number }> | undefined) || [];
  const separatorSet = useMemo(
    () => new Set<number>(((activeFile as any)?.separatorPages as number[] | undefined) || []),
    [activeFile]
  );

  // Keep currentSheetIdx clamped if sheets change or file changes
  useEffect(() => {
    if (sheets.length > 0 && currentSheetIdx >= sheets.length) {
      setCurrentSheetIdx(Math.max(0, sheets.length - 1));
    }
  }, [sheets.length, currentSheetIdx, selectedFileIdx]);

  if (!activeFile) {
    return (
      <main className="page" style={{ background: '#f7f4ee', minHeight: '100dvh', padding: 24, textAlign: 'center' }}>
        <Topbar title="Print Preview" back onBack={() => go('basket')} />
        <div style={{ marginTop: 40, color: '#64748b' }}>No documents in basket to preview.</div>
        <button className="primary" style={{ marginTop: 20 }} onClick={() => go('basket')}>Return to Basket</button>
      </main>
    );
  }

  return (
    <main className="page preview-page" style={{ background: '#f7f4ee', minHeight: '100dvh', display: 'flex', flexDirection: 'column' }}>
      <Topbar title="Print Preview" back onBack={() => go('basket')} />

      <div style={{ flex: 1, padding: '16px 20px calc(140px + env(safe-area-inset-bottom, 0px))', maxWidth: 480, margin: '0 auto', width: '100%', boxSizing: 'border-box' }}>
        {/* Switcher only for unrelated/non-merged items (Photo sheet or separate Report files), never splitting a merged doc */}
        {files.length > 1 && files.some(f => Boolean((f as any).isPhotoSheet) || Boolean((f as any).isReport)) && (
          <div style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 10, marginBottom: 10 }}>
            {files.map((f, idx) => (
              <button
                key={f.id}
                onClick={() => { setSelectedFileIdx(idx); setCurrentSheetIdx(0); }}
                style={{
                  padding: '6px 12px',
                  borderRadius: 8,
                  fontSize: 12,
                  fontWeight: 700,
                  border: idx === selectedFileIdx ? '2px solid #0f172a' : '1px solid #cbd5e1',
                  background: idx === selectedFileIdx ? '#0f172a' : '#fff',
                  color: idx === selectedFileIdx ? '#fff' : '#475569',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap'
                }}
              >
                {f.name}
              </button>
            ))}
          </div>
        )}

        {/* Merged Segments Summary Pill (All merged docs shown continuously below) */}
        {mergedSegments.length > 1 && (
          <div style={{ background: '#fff', border: '1px solid #cbd5e1', borderRadius: 10, padding: '8px 12px', marginBottom: 10, fontSize: 11, color: '#334155', lineHeight: 1.4 }}>
            <strong style={{ color: '#0f172a' }}>Merged Document ({mergedSegments.length} files · {totalSheets} sides):</strong>{' '}
            {mergedSegments.map((seg, i) => `${seg.name} (p.${seg.startPage}–${seg.endPage})${i < mergedSegments.length - 1 ? ' | ' : ''}`).join('')}
          </div>
        )}

        {/* Header Label: What you see is what prints */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, fontSize: 13 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ color: '#64748b', fontWeight: 600 }}>What you see is what prints</span>
            <span style={{ fontSize: 10, fontWeight: 800, background: '#dcfce7', color: '#166534', padding: '2px 6px', borderRadius: 4 }}>
              Ultra HD 300 DPI
            </span>
          </div>
          <b style={{ color: '#0f172a', fontWeight: 800 }}>{totalSheets} Sheet{totalSheets !== 1 ? 's' : ''}</b>
        </div>

        {/* Color & Duplex Banner */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 6 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ background: '#e2e8f0', color: '#334155', padding: '3px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
              {activeFile.settings.colorMode === 'bw' ? 'B&W' : activeFile.settings.colorMode === 'custom' ? `Custom (${(activeFile.settings.colorPlan?.colorPages || []).length} col)` : 'Colour'} · {activeFile.settings.copies || 1} {(activeFile.settings.copies || 1) === 1 ? 'copy' : 'copies'}
            </span>
            <span style={{ background: '#dbeafe', color: '#1d4ed8', padding: '3px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
              {activeFile.settings.sided === 'double' ? '2-2 Back-to-Back' : '1-1 Single Sided'}
            </span>
            {activeFile.settings.range && activeFile.settings.range !== 'all' && (
              <span style={{ background: '#ede9fe', color: '#5b21b6', padding: '3px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
                Range: {activeFile.settings.range}
              </span>
            )}
            {activeFile.settings.orientation && activeFile.settings.orientation !== 'auto' && (
              <span style={{ background: '#fef3c7', color: '#92400e', padding: '3px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
                {activeFile.settings.orientation === 'landscape' ? 'Landscape' : 'Portrait'}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setZoomLevel(z => z === 1 ? 1.5 : z === 1.5 ? 2 : 1)}
            style={{
              padding: '3px 10px',
              borderRadius: 6,
              border: '1px solid #cbd5e1',
              background: zoomLevel > 1 ? '#0f172a' : '#fff',
              color: zoomLevel > 1 ? '#fff' : '#0f172a',
              fontSize: 11,
              fontWeight: 700,
              cursor: 'pointer'
            }}
          >
            🔍 {zoomLevel > 1 ? `${zoomLevel * 100}% Fit` : 'Zoom'}
          </button>
        </div>

        {/* Auto Notes (e.g. Mixed slide notice) */}
        {layoutResult.notes.length > 0 && (
          <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 10, padding: '8px 12px', marginBottom: 14, fontSize: 12, color: '#166534', fontWeight: 600 }}>
            {layoutResult.notes.join(' ')}
          </div>
        )}

        {/* ── All Merged Sheets Previewed Together Vertically ── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {sheets.map((sheetItem: SheetLayout, sIdx: number) => {
            const sWidth = sheetItem?.width || 210;
            const sHeight = sheetItem?.height || 297;
            const sheetAspect = sWidth / sHeight;
            const sheetPagesList = sheetItem.pages || [];
            const nonNotePages = sheetPagesList.filter(p => !p.isHandoutNoteLine);
            const firstContentPage = nonNotePages[0];
            const matchingSeg = firstContentPage
              ? mergedSegments.find(seg => firstContentPage.pageNumber >= seg.startPage && firstContentPage.pageNumber <= seg.endPage)
              : undefined;

            return (
              <div key={`sheet-wrap-${sIdx}`}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, fontSize: 11, fontWeight: 700, color: '#475569' }}>
                  <span>
                    Sheet {sIdx + 1} of {totalSheets}
                    {activeFile.settings.sided === 'double' ? ` · ${sheetItem.side === 'front' ? 'Front' : 'Back'}` : ''}
                    {matchingSeg ? ` · ${matchingSeg.name}` : ''}
                  </span>
                </div>

                <div style={{
                  overflowX: zoomLevel > 1 ? 'auto' : 'visible',
                  overflowY: zoomLevel > 1 ? 'auto' : 'visible',
                  maxHeight: zoomLevel > 1 ? '60vh' : undefined,
                  borderRadius: 8,
                  padding: zoomLevel > 1 ? 4 : 0,
                  display: 'flex',
                  justifyContent: 'center'
                }}>
                  <div style={{
                    position: 'relative',
                    width: zoomLevel > 1 ? `${zoomLevel * 100}%` : '100%',
                    minWidth: zoomLevel > 1 ? `${zoomLevel * 100}%` : undefined,
                    maxWidth: zoomLevel > 1 ? undefined : (sheetAspect >= 1 ? 520 : 380),
                    margin: '0 auto',
                    aspectRatio: `${sheetAspect}`,
                    background: '#ffffff',
                    borderRadius: 6,
                    border: '1.5px solid #cbd5e1',
                    boxShadow: '0 6px 18px rgba(15,23,42,0.08)',
                    overflow: 'hidden',
                    boxSizing: 'border-box',
                    transition: 'width 0.15s ease'
                  }}>
                    {(activeFile.settings.layout === 'booklet' || activeFile.settings.booklet) && (
                      <div style={{
                        position: 'absolute',
                        left: '50%',
                        top: 0,
                        bottom: 0,
                        borderLeft: '2px dashed #94a3b8',
                        zIndex: 10,
                        pointerEvents: 'none'
                      }}>
                        <span style={{
                          position: 'absolute',
                          top: 8,
                          left: 4,
                          fontSize: 9,
                          fontWeight: 800,
                          color: '#64748b',
                          background: 'rgba(255,255,255,0.9)',
                          padding: '1px 5px',
                          borderRadius: 4,
                          border: '1px solid #cbd5e1'
                        }}>
                          CENTER FOLD
                        </span>
                      </div>
                    )}

                    {sheetPagesList.length === 0 && (
                      <div style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: 16,
                        textAlign: 'center',
                        color: '#64748b',
                        background: '#f8fafc',
                        fontSize: 12,
                        fontWeight: 700
                      }}>
                        <span>Empty Back Side</span>
                        <span style={{ fontSize: 10, fontWeight: 500, marginTop: 4, color: '#94a3b8' }}>
                          Next document starts on a fresh Sheet Front (zero cross-file overlap)
                        </span>
                      </div>
                    )}

                    {sheetPagesList.map((p, idx) => {
                      const leftPct = (p.x / sWidth) * 100;
                      const topPct = (p.y / sHeight) * 100;
                      const widthPct = (p.width / sWidth) * 100;
                      const heightPct = (p.height / sHeight) * 100;

                      if (p.isHandoutNoteLine) {
                        return (
                          <div
                            key={`note-${sIdx}-${idx}`}
                            style={{
                              position: 'absolute',
                              left: `${leftPct}%`,
                              top: `${topPct}%`,
                              width: `${widthPct}%`,
                              height: `${heightPct}%`,
                              display: 'flex',
                              flexDirection: 'column',
                              justifyContent: 'space-around',
                              padding: '8px 6px',
                              boxSizing: 'border-box',
                              background: '#f8fafc',
                              border: '1px dashed #cbd5e1',
                              borderRadius: 4
                            }}
                          >
                            <div style={{ fontSize: 9, fontWeight: 700, color: '#94a3b8', textAlign: 'center', marginBottom: 2 }}>NOTES</div>
                            <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
                            <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
                            <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
                          </div>
                        );
                      }

                      const isCustomColour = activeFile.settings.colorMode === 'custom' || activeFile.settings.colorPlan?.mode === 'custom';
                      const customPages = activeFile.settings.colorPlan?.colorPages || [];
                      const isColourPage = activeFile.settings.colorMode === 'color' ||
                        (isCustomColour && customPages.includes(p.pageNumber)) ||
                        (activeFile.settings.colorMode === 'auto' && p.pageNumber <= (activeFile.colorPages || 0));

                      return (
                        <div
                          key={`page-${sIdx}-${p.pageNumber}-${idx}`}
                          style={{
                            position: 'absolute',
                            left: `${leftPct}%`,
                            top: `${topPct}%`,
                            width: `${widthPct}%`,
                            height: `${heightPct}%`,
                            background: isColourPage ? '#eff6ff' : '#ffffff',
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            justifyContent: 'center',
                            padding: 4,
                            boxSizing: 'border-box',
                            overflow: 'hidden'
                          }}
                        >
                          <div style={{
                            width: '100%',
                            height: '100%',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            transform: p.rotation ? `rotate(${p.rotation}deg)` : 'none',
                            transition: 'transform 0.2s ease'
                          }}>
                            <DocumentPageSlot
                              file={activeFile}
                              pageNumber={p.pageNumber}
                              rotation={p.rotation}
                              isColour={isColourPage}
                            />
                          </div>
                          <div style={{
                            position: 'absolute',
                            bottom: 4,
                            right: 4,
                            background: isColourPage ? '#3b82f6' : '#334155',
                            color: '#ffffff',
                            fontSize: 10,
                            fontWeight: 800,
                            padding: '1px 5px',
                            borderRadius: 4,
                            zIndex: 5
                          }}>
                            {p.pageNumber}
                          </div>
                          {isColourPage && (
                            <div style={{
                              position: 'absolute',
                              top: 4,
                              left: 4,
                              width: 7,
                              height: 7,
                              borderRadius: '50%',
                              background: '#2563eb',
                              zIndex: 5
                            }} title="Colour page" />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Bottom Button */}
      <div style={{
        position: 'fixed',
        bottom: 0,
        left: 0,
        right: 0,
        background: '#fff',
        borderTop: '1px solid #e2e8f0',
        padding: '12px 20px calc(24px + env(safe-area-inset-bottom, 0px))',
        zIndex: 40,
        boxShadow: '0 -4px 16px rgba(0,0,0,0.06)'
      }}>
        <button
          className="primary full"
          style={{ width: '100%', padding: 15, fontSize: 16, fontWeight: 700, borderRadius: 14 }}
          onClick={() => go('checkout')}
        >
          Preview looks good — Proceed to Checkout
        </button>
      </div>
    </main>
  );
}

export default PrintPreview;
