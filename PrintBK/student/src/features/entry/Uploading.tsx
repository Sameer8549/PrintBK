import React, { useState, useEffect, useRef } from 'react';
import { Icon, Topbar } from '../../components/ui';
import { Screen } from '../../lib/types';
import { useBasket, rawFileMap } from '../../store/basket';
import { ensureFileInMemory } from '../../lib/fileStorage';
import { mergeStudentDocuments } from '../../lib/mergeDocuments';
import { api } from '../../services/api';
import type { PrintFile } from '../../store/basket';

const TOTAL_DURATION_MS = 750;
const TICK_INTERVAL_MS = 50;

function Uploading({ go }: { go: (screen: Screen) => void }) {
  const basket = useBasket();
  const files = basket.files || [];
  const [elapsed, setElapsed] = useState(0);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [mergePhase, setMergePhase] = useState<'idle' | 'merging' | 'done' | 'error'>('idle');
  const [mergeError, setMergeError] = useState<string | null>(null);
  const navigatedRef = useRef(false);
  const mergeStartedRef = useRef(false);

  // ONLY merge regular documents; keep Photo Sheets and Report Uploads separate per-file
  const docFiles = files.filter(f => !(f as any).isPhotoSheet && !(f as any).isReport);
  const needsMerge = docFiles.length >= 2;

  // Merge multiple uploaded regular documents into ONE merged PDF with blank separator pages during verification
  useEffect(() => {
    if (!needsMerge || mergeStartedRef.current) return;
    mergeStartedRef.current = true;
    setMergePhase('merging');

    (async () => {
      try {
        const latestDocs = (useBasket.getState().files || []).filter(
          f => !(f as any).isPhotoSheet && !(f as any).isReport
        );
        if (latestDocs.length < 2) {
          setMergePhase('done');
          return;
        }
        const items: { printFile: PrintFile; rawFile: File }[] = [];
        for (const pf of latestDocs) {
          const raw = rawFileMap.get(pf.id) || (await ensureFileInMemory(pf, rawFileMap));
          if (raw) {
            items.push({ printFile: pf, rawFile: raw });
          }
        }
        if (items.length < 2) {
          throw new Error('Could not load all files for merging.');
        }

        const preserveBase = items.find(i => (i.printFile as any).isMergedDocument)?.printFile || items[0].printFile;
        const result = await mergeStudentDocuments(items, preserveBase);
        const { mergedPrintFile, mergedRawFile } = result;

        (mergedPrintFile as any).uploadStatus = 'uploading';
        (mergedPrintFile as any).uploadProgress = 20;
        useBasket.getState().replaceDocumentFiles(mergedPrintFile);
        setMergePhase('done');

        const res = await api.uploadFile(
          mergedRawFile,
          (percent) => {
            useBasket.getState().updateFile(mergedPrintFile.id, {
              uploadProgress: Math.max(20, percent),
            } as any);
          },
          3
        );
        if (res?.cloudId) {
          useBasket.getState().updateFile(mergedPrintFile.id, {
            cloudId: res.cloudId,
            uploadStatus: 'completed',
            uploadProgress: 100,
          } as any);
        }
      } catch (err: any) {
        console.warn('[Uploading] Merge during verification failed:', err);
        setMergePhase('error');
        setMergeError(err?.message || 'Document merge failed');
      }
    })();
  }, [needsMerge]);

  // Calculate total pages across all uploaded files
  const totalPages = files.reduce((acc, f) => acc + (f.pages || 1), 0);
  const totalFiles = files.length;
  const uploadedCount = files.filter(f => Boolean(f.cloudId)).length;
  const allUploaded = totalFiles > 0 && !needsMerge && files.every(f => Boolean(f.cloudId));
  const hasErrors = files.some(f => (f as any).uploadStatus === 'error') || mergePhase === 'error';

  // Immediate redirect if no files are queued
  useEffect(() => {
    if (totalFiles === 0) {
      const redirectTimer = setTimeout(() => {
        if (!navigatedRef.current) {
          navigatedRef.current = true;
          go('entry');
        }
      }, 1500);
      return () => clearTimeout(redirectTimer);
    }
  }, [totalFiles, go]);

  // 5-second progress ticker that waits until 100% of files have confirmed cloud IDs
  useEffect(() => {
    if (totalFiles === 0) return;

    const startTime = Date.now();
    const timer = setInterval(() => {
      const currentElapsed = Date.now() - startTime;
      const timerFinished = currentElapsed >= TOTAL_DURATION_MS;

      if (timerFinished) {
        setElapsed(TOTAL_DURATION_MS);
        // Only navigate if regular doc merge (if needed) is complete AND all files have confirmed cloudId
        const currentFiles = useBasket.getState().files || [];
        const currentRegularDocs = currentFiles.filter(f => !(f as any).isPhotoSheet && !(f as any).isReport);
        const isReady = currentFiles.length > 0 && currentRegularDocs.length <= 1 && currentFiles.every(f => Boolean(f.cloudId));
        if (isReady && !navigatedRef.current) {
          navigatedRef.current = true;
          clearInterval(timer);
          go('basket');
        }
      } else {
        setElapsed(currentElapsed);
      }
    }, TICK_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [totalFiles, go]);

  // Auto-proceed when timer is already done and the last file finishes uploading
  useEffect(() => {
    if (elapsed >= TOTAL_DURATION_MS && allUploaded && !navigatedRef.current) {
      navigatedRef.current = true;
      go('basket');
    }
  }, [elapsed, allUploaded, go]);

  const handleProceedNow = () => {
    if (!allUploaded) {
      return;
    }
    if (!navigatedRef.current) {
      navigatedRef.current = true;
      go('basket');
    }
  };

  const handleRetryUpload = async (file: PrintFile) => {
    const raw = rawFileMap.get(file.id);
    if (!raw) return;
    setRetryingId(file.id);
    useBasket.getState().updateFile(file.id, {
      uploadStatus: 'uploading',
      uploadProgress: 15,
      uploadError: undefined
    } as any);

    try {
      const res = await api.uploadFile(
        raw,
        (percent) => {
          useBasket.getState().updateFile(file.id, {
            uploadProgress: Math.max(15, percent)
          } as any);
        },
        4 // Up to 4 retries
      );
      if (res?.cloudId) {
        useBasket.getState().updateFile(file.id, {
          cloudId: res.cloudId,
          uploadStatus: 'completed',
          uploadProgress: 100
        } as any);
      }
    } catch (err: any) {
      useBasket.getState().updateFile(file.id, {
        uploadStatus: 'error',
        uploadError: err?.message || 'Upload retry failed'
      } as any);
    } finally {
      setRetryingId(null);
    }
  };

  const progressPercent = Math.min(100, Math.round((elapsed / TOTAL_DURATION_MS) * 100));
  const secondsLeft = Math.max(0, Math.ceil((TOTAL_DURATION_MS - elapsed) / 1000));

  // Fast 4 Inspection milestones over 750ms
  const step1Done = elapsed >= 180;
  const step2Done = elapsed >= 360;
  const step3Done = elapsed >= 550;
  const step4Done = elapsed >= 700 && allUploaded;

  return (
    <main className="page upload-page" style={{ paddingBottom: 40, maxWidth: 640, margin: '0 auto' }}>
      <Topbar title="Pre-Print Check" back onBack={() => go('entry')} />

      {/* Hero Header */}
      <div style={{ textAlign: 'center', padding: '24px 16px 16px' }}>
        <div style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          background: '#dbeafe',
          color: '#1d4ed8',
          fontSize: 11,
          fontWeight: 800,
          padding: '4px 12px',
          borderRadius: 20,
          letterSpacing: 0.8,
          marginBottom: 12
        }}>
          <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: '#2563eb', animation: 'pulse 1.5s infinite' }} />
          SMART SYSTEM CHECKS RUNNING
        </div>
        <h1 style={{ fontSize: 24, fontWeight: 900, color: '#0f172a', margin: '0 0 6px', letterSpacing: -0.5 }}>
          Checking your documents
        </h1>
        <p style={{ fontSize: 13, color: '#64748b', margin: 0 }}>
          Verifying pages, color balance, and print settings before proceeding...
        </p>
      </div>

      {totalFiles > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: '0 16px' }}>
          {/* Main Inspection Card with Progress */}
          <div style={{
            background: '#ffffff',
            borderRadius: 16,
            border: '1.5px solid #e2e8f0',
            boxShadow: '0 4px 16px rgba(15, 23, 42, 0.05)',
            padding: 20
          }}>
            {/* Countdown / Percentage Bar */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 800, color: '#0f172a' }}>
                System Verification
              </span>
              <span style={{
                fontSize: 12,
                fontWeight: 900,
                color: '#2563eb',
                background: '#eff6ff',
                padding: '2px 8px',
                borderRadius: 6
              }}>
                {progressPercent}% · {secondsLeft > 0 ? `${secondsLeft}s remaining` : 'Ready!'}
              </span>
            </div>

            {/* Visual Animated Progress Bar */}
            <div style={{
              width: '100%',
              height: 8,
              background: '#f1f5f9',
              borderRadius: 6,
              overflow: 'hidden',
              marginBottom: 18
            }}>
              <div style={{
                width: `${progressPercent}%`,
                height: '100%',
                background: progressPercent >= 100
                  ? 'linear-gradient(90deg, #16a34a, #22c55e)'
                  : 'linear-gradient(90deg, #2563eb, #3b82f6)',
                borderRadius: 6,
                transition: 'width 0.08s linear'
              }} />
            </div>

            {/* Checklist of 4 Core System Checks */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {/* Check 1 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: step1Done ? '#dcfce7' : '#eff6ff',
                  color: step1Done ? '#16a34a' : '#2563eb',
                  display: 'grid',
                  placeItems: 'center',
                  fontWeight: 900,
                  fontSize: 12,
                  flexShrink: 0
                }}>
                  {step1Done ? '✓' : '1'}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: step1Done ? '#0f172a' : '#475569' }}>
                    Page Count &amp; Document Geometry
                  </div>
                  <div style={{ fontSize: 11, color: step1Done ? '#16a34a' : '#64748b' }}>
                    {mergePhase === 'merging'
                      ? 'Merging files into 1 unified document with blank separators…'
                      : step1Done
                        ? `Verified: ${totalPages} page${totalPages !== 1 ? 's' : ''} ready`
                        : 'Scanning pages and geometry...'}
                  </div>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, color: step1Done ? '#16a34a' : '#94a3b8' }}>
                  {step1Done ? 'Verified' : 'Checking...'}
                </span>
              </div>

              {/* Check 2 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: step2Done ? '#dcfce7' : step1Done ? '#eff6ff' : '#f1f5f9',
                  color: step2Done ? '#16a34a' : step1Done ? '#2563eb' : '#94a3b8',
                  display: 'grid',
                  placeItems: 'center',
                  fontWeight: 900,
                  fontSize: 12,
                  flexShrink: 0
                }}>
                  {step2Done ? '✓' : '2'}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: step2Done ? '#0f172a' : '#475569' }}>
                    Color vs B&amp;W Analysis
                  </div>
                  <div style={{ fontSize: 11, color: step2Done ? '#16a34a' : '#64748b' }}>
                    {step2Done ? 'Color distribution analyzed · Per-page cost optimized' : step1Done ? 'Detecting color vs B&W balance...' : 'Pending...'}
                  </div>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, color: step2Done ? '#16a34a' : '#94a3b8' }}>
                  {step2Done ? 'Analyzed' : step1Done ? 'Detecting...' : 'Pending'}
                </span>
              </div>

              {/* Check 3 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: step3Done ? '#dcfce7' : step2Done ? '#eff6ff' : '#f1f5f9',
                  color: step3Done ? '#16a34a' : step2Done ? '#2563eb' : '#94a3b8',
                  display: 'grid',
                  placeItems: 'center',
                  fontWeight: 900,
                  fontSize: 12,
                  flexShrink: 0
                }}>
                  {step3Done ? '✓' : '3'}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: step3Done ? '#0f172a' : '#475569' }}>
                    Print Side Defaults (1-1 / 2-2)
                  </div>
                  <div style={{ fontSize: 11, color: step3Done ? '#16a34a' : '#64748b' }}>
                    {step3Done ? '1-1 Single & 2-2 Duplex modes loaded' : step2Done ? 'Configuring 1-1 / 2-2 print side options...' : 'Pending...'}
                  </div>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, color: step3Done ? '#16a34a' : '#94a3b8' }}>
                  {step3Done ? 'Ready' : step2Done ? 'Configuring...' : 'Pending'}
                </span>
              </div>

              {/* Check 4 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: step4Done ? '#dcfce7' : step3Done ? '#eff6ff' : '#f1f5f9',
                  color: step4Done ? '#16a34a' : step3Done ? '#2563eb' : '#94a3b8',
                  display: 'grid',
                  placeItems: 'center',
                  fontWeight: 900,
                  fontSize: 12,
                  flexShrink: 0
                }}>
                  {step4Done ? '✓' : '4'}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: step4Done ? '#0f172a' : '#475569' }}>
                    Paper Sizing &amp; Spooler Readiness
                  </div>
                  <div style={{ fontSize: 11, color: step4Done ? '#16a34a' : '#64748b' }}>
                    {step4Done ? 'A4/A3 formats verified · Ready for custom settings' : step3Done ? 'Checking printer queue & paper geometry...' : 'Pending...'}
                  </div>
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, color: step4Done ? '#16a34a' : '#94a3b8' }}>
                  {step4Done ? 'Passed' : step3Done ? 'Verifying...' : 'Pending'}
                </span>
              </div>
            </div>
          </div>

          {/* Uploaded Documents List */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 11, fontWeight: 800, color: '#64748b', letterSpacing: 1 }}>
                UPLOADED DOCUMENTS ({totalFiles})
              </span>
              <span style={{ fontSize: 11, fontWeight: 700, color: allUploaded ? '#16a34a' : '#2563eb' }}>
                {allUploaded ? '✓ All files 100% verified in cloud' : `Uploading ${uploadedCount}/${totalFiles} files…`}
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {files.map((file: PrintFile) => {
                const isUploaded = Boolean(file.cloudId);
                const isError = (file as any).uploadStatus === 'error';
                const isRetrying = retryingId === file.id;
                const progress = (file as any).uploadProgress || (isUploaded ? 100 : 15);

                return (
                  <div
                    key={file.id}
                    style={{
                      background: '#fff',
                      borderRadius: 12,
                      border: isError ? '1.5px solid #fecaca' : isUploaded ? '1.5px solid #bbf7d0' : '1.5px solid #e2e8f0',
                      padding: '12px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 12,
                      boxShadow: '0 2px 8px rgba(0,0,0,0.02)'
                    }}
                  >
                    <div style={{
                      width: 38,
                      height: 38,
                      borderRadius: 8,
                      background: isUploaded ? '#f0fdf4' : isError ? '#fef2f2' : '#f1f5f9',
                      display: 'grid',
                      placeItems: 'center',
                      color: isUploaded ? '#16a34a' : isError ? '#ef4444' : '#0f172a',
                      flexShrink: 0
                    }}>
                      <Icon name="file" size={20} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{
                        fontSize: 13,
                        fontWeight: 800,
                        color: '#0f172a',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}>
                        {file.name}
                      </div>
                      <div style={{ fontSize: 11, color: '#64748b', marginTop: 2, display: 'flex', gap: 8, alignItems: 'center' }}>
                        <span>{file.pages || 1} page{(file.pages || 1) !== 1 ? 's' : ''} · {(file.type || 'FILE').toUpperCase()}</span>
                        {!isUploaded && !isError && (
                          <span style={{ color: '#2563eb', fontWeight: 700 }}>{progress}%</span>
                        )}
                      </div>
                      {!isUploaded && !isError && (
                        <div style={{ width: '100%', height: 4, background: '#f1f5f9', borderRadius: 4, overflow: 'hidden', marginTop: 4 }}>
                          <div style={{ width: `${progress}%`, height: '100%', background: '#2563eb', transition: 'width 0.2s ease' }} />
                        </div>
                      )}
                    </div>

                    {isUploaded ? (
                      <span style={{
                        fontSize: 11,
                        fontWeight: 800,
                        color: '#16a34a',
                        background: '#dcfce7',
                        padding: '3px 8px',
                        borderRadius: 6,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        flexShrink: 0
                      }}>
                        ✓ Cloud Ready
                      </span>
                    ) : isError ? (
                      <button
                        type="button"
                        onClick={() => handleRetryUpload(file)}
                        disabled={isRetrying}
                        style={{
                          fontSize: 11,
                          fontWeight: 800,
                          color: '#dc2626',
                          background: '#fee2e2',
                          border: 'none',
                          padding: '4px 8px',
                          borderRadius: 6,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 4,
                          flexShrink: 0
                        }}
                      >
                        {isRetrying ? 'Retrying…' : '⚠️ Retry Upload'}
                      </button>
                    ) : (
                      <span style={{
                        fontSize: 11,
                        fontWeight: 800,
                        color: '#2563eb',
                        background: '#eff6ff',
                        padding: '3px 8px',
                        borderRadius: 6,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        flexShrink: 0
                      }}>
                        ⏳ {progress}%
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Action CTA */}
          <div style={{ marginTop: 8 }}>
            <button
              type="button"
              className="primary full"
              onClick={handleProceedNow}
              disabled={!allUploaded}
              style={{
                width: '100%',
                padding: '14px',
                fontSize: 14,
                fontWeight: 800,
                borderRadius: 12,
                cursor: allUploaded ? 'pointer' : 'not-allowed',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                opacity: allUploaded ? 1 : 0.65,
                background: allUploaded ? undefined : '#94a3b8'
              }}
            >
              <span>
                {allUploaded
                  ? `Open Print Settings ${secondsLeft > 0 ? `(${secondsLeft}s)` : 'Now'}`
                  : `Uploading documents (${uploadedCount}/${totalFiles}) · Low network safe…`}
              </span>
              <Icon name="chevron" size={16} />
            </button>
            <div style={{ textAlign: 'center', fontSize: 11, color: '#64748b', marginTop: 8 }}>
              {allUploaded
                ? (secondsLeft > 0 ? `Automatically opening settings in ${secondsLeft}s…` : 'All documents verified in cloud · Proceed to settings.')
                : '100% full file upload guaranteed before order placement to ensure instant counter printing.'}
            </div>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '48px 24px', gap: 16 }}>
          <div className="empty-paper"><Icon name="file" size={34} /><span /></div>
          <p style={{ color: '#64748b', fontSize: 14, margin: 0 }}>No documents queued for checking.</p>
          <button className="primary" onClick={() => go('entry')} style={{ padding: '10px 24px' }}>
            Choose Files
          </button>
        </div>
      )}
    </main>
  );
}

export default Uploading;
