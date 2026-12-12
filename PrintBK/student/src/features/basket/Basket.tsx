import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Icon, Topbar } from '../../components/ui';
import { Screen, Sheet } from '../../lib/types';
import { notify } from '../../lib/store';
import { useBasket, usePricing, fileFromRaw, rawFileMap } from '../../store/basket';
import { useShopConfig } from '../../store/shopConfig';
import { browseAndAddFiles } from '../../lib/filePicker';
import { api } from '../../services/api';
import { type PrintFile, parsePageRange } from '@printbk/shared';
import { DocumentPageSlot, getPdfJsLib } from '../preview/DocumentPageSlot';
import { ensureFileInMemory, saveFileBlob } from '../../lib/fileStorage';
import { PDFDocument } from 'pdf-lib';


/* ─── Option helper functions ─────────────────────── */
function getColorOptions(bwRate: number, colourRate: number, isBwAvail = true, isColourAvail = true) {
  return [
    { value: 'bw' as const,     label: 'B&W',        sub: isBwAvail ? `₹${bwRate.toFixed(2)}/p` : 'Paused', disabled: !isBwAvail },
    { value: 'color' as const,  label: 'Colour',     sub: isColourAvail ? `₹${colourRate.toFixed(2)}/p` : 'Paused', disabled: !isColourAvail },
    { value: 'custom' as const, label: 'Custom',     sub: isColourAvail ? 'pick pgs' : 'Paused', disabled: !isColourAvail },
  ];
}
function getSidedOptions(bwRate: number, duplexRate: number) {
  return [
    {
      value: 'single' as const,
      badge: '1-1',
      label: '1-1 (1-Sided)',
      sub: `₹${bwRate.toFixed(2)}/sheet · Single side`,
      icon: '📄'
    },
    {
      value: 'double' as const,
      badge: '2-2',
      label: '2-2 (2-Sided)',
      sub: `₹${duplexRate.toFixed(2)}/side · Back-to-Back (Eco)`,
      icon: '🔄'
    },
  ];
}

function checkZipSafety(zip: any, compressedSize: number) {
  const entries = Object.values(zip.files) as any[];
  if (entries.length > 10000) {
    throw new Error('Zip bomb detected: excessive zip entries (> 10,000)');
  }
  let totalUncompressed = 0;
  for (const entry of entries) {
    const uncomp = entry._data?.uncompressedSize ?? 0;
    totalUncompressed += uncomp;
  }
  if (totalUncompressed > 100 * 1024 * 1024) {
    throw new Error('Zip bomb detected: uncompressed size exceeds 100MB limit');
  }
  if (compressedSize > 5 * 1024 * 1024 && totalUncompressed / compressedSize > 10) {
    throw new Error('Zip bomb detected: excessive compression ratio (> 10:1)');
  }
}

function withTimeout<T>(promise: Promise<T>, ms = 15000, fallbackMessage = 'Preview timed out'): Promise<T> {
  let timer: any;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(fallbackMessage)), ms);
  });
  return Promise.race([
    promise.then(res => { clearTimeout(timer); return res; }),
    timeoutPromise
  ]);
}

/* ─── Actual Document Preview (PDF Canvas / Image / PPTX / DOCX / Slider) ── */
function DocumentPreview({ file, go }: { file: PrintFile; go?: (screen: Screen) => void }) {
  const [resolvedFile, setResolvedFile] = useState<File | null>(() => rawFileMap.get(file.id) || null);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(file.pages || 1);
  const [loading, setLoading] = useState(false);
  const [previewTimedOut, setPreviewTimedOut] = useState(false);
  const [isBlankPage, setIsBlankPage] = useState(false);
  const [isLowDpiImage, setIsLowDpiImage] = useState(false);
  const [officeSecurityError, setOfficeSecurityError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<any>(null);
  const [rendered, setRendered] = useState(false);

  // Auto-restore file from IndexedDB / Cloud if raw is missing (e.g. after reload or tab exit)
  useEffect(() => {
    let active = true;
    const fromMap = rawFileMap.get(file.id);
    if (fromMap) {
      if (resolvedFile !== fromMap) setResolvedFile(fromMap);
      return;
    }
    ensureFileInMemory(file, rawFileMap).then((f) => {
      if (active && f) {
        setResolvedFile(f);
      }
    });
    return () => { active = false; };
  }, [file.id, resolvedFile]);

  useEffect(() => {
    if (file.pages && file.pages !== totalPages) {
      setTotalPages(file.pages);
    }
  }, [file.pages]);

  const [officeSlides, setOfficeSlides] = useState<{ title: string; bullets: string[] }[]>([]);
  const [officePages, setOfficePages] = useState<string[][]>([]);
  const [officeThumb, setOfficeThumb] = useState<string | null>(null);
  const pptxContainerRef = useRef<HTMLDivElement | null>(null);
  const pptxViewerRef = useRef<any>(null);
  const [hasPptxRendered, setHasPptxRendered] = useState(false);

  const raw = resolvedFile || rawFileMap.get(file.id);
  const s = file.settings || ({} as any);
  const separatorPages = ((file as any).separatorPages as number[] | undefined) || [];
  const separatorSet = useMemo(() => new Set<number>(separatorPages), [separatorPages.join(',')]);
  const isCurrentPageBlankSeparator = separatorSet.has(page);

  const activeRangePages = useMemo(() => {
    const maxP = Math.max(1, totalPages || file.pages || 1);
    const parsed = parsePageRange(s.range || 'all', maxP).pages;
    return parsed.length > 0 ? parsed : Array.from({ length: maxP }, (_, i) => i + 1);
  }, [s.range, totalPages, file.pages]);

  useEffect(() => {
    if (activeRangePages.length > 0 && !activeRangePages.includes(page)) {
      setPage(activeRangePages[0]);
    }
  }, [activeRangePages, page]);

  const isCustom = s.colorMode === 'custom' || s.colorPlan?.mode === 'custom';
  const customColorPages = s.colorPlan?.colorPages || [];
  const isCurrentPageColor = (s.colorMode === 'color' || s.colorMode === 'colour')
    ? true
    : s.colorMode === 'bw'
      ? false
      : isCustom
        ? customColorPages.includes(page)
        : (file.colorPages ? page <= file.colorPages : false);
  const isBW = !isCurrentPageColor;
  const isDouble = s.sided === 'double';
  const nUp = s.nUp ?? 1;

  const fileName = (raw?.name || file.name || '').toLowerCase();
  const pagePreviews: string[] | undefined = (file as any).pagePreviewUrls;
  const instantPagePreview = Array.isArray(pagePreviews) ? pagePreviews[page - 1] : undefined;
  const isPdf = !instantPagePreview && fileName.endsWith('.pdf');
  const isPpt = fileName.endsWith('.pptx') || fileName.endsWith('.ppt') || fileName.endsWith('.odp');
  const isDoc = fileName.endsWith('.docx') || fileName.endsWith('.doc') || fileName.endsWith('.odt');
  const isPhotoSheet = Boolean((file as any).isPhotoSheet);
  const isImage = Boolean(instantPagePreview) || (!isPdf && (Boolean(raw?.type?.startsWith('image/')) || /\.(jpe?g|png|webp|gif)$/i.test(fileName) || isPhotoSheet));

  // 1. Check Image DPI for printing quality
  useEffect(() => {
    if (!raw || !isImage) return;
    let active = true;
    const url = URL.createObjectURL(raw);
    const img = new Image();
    img.onload = () => {
      if (!active) return;
      // An A4 sheet at 150 DPI is ~1240x1754. Flag image if under 600px width/height
      if (img.naturalWidth < 600 || img.naturalHeight < 600) {
        setIsLowDpiImage(true);
      } else {
        setIsLowDpiImage(false);
      }
    };
    img.src = url;
    return () => {
      active = false;
      URL.revokeObjectURL(url);
    };
  }, [raw, isImage]);

  // 2. Load PDF with 15s timeout
  useEffect(() => {
    if (!raw || !isPdf) return;
    let active = true;

    async function loadPdf() {
      setLoading(true);
      try {
        await withTimeout((async () => {
          const pdfjs = await getPdfJsLib();
          if (pdfjs && active) {
            const buffer = await raw!.arrayBuffer();
            if (!active) return;
            const doc = await pdfjs.getDocument({ data: buffer }).promise;
            if (!active) return;
            setPdfDoc(doc);
            setTotalPages(doc.numPages);

            const metrics = [];
            for (let pNum = 1; pNum <= Math.min(doc.numPages, 100); pNum++) {
              try {
                const p = await doc.getPage(pNum);
                const vp = p.getViewport({ scale: 1.0 });
                metrics.push({
                  pageNumber: pNum,
                  width: vp.width,
                  height: vp.height,
                  rotation: p.rotate || 0
                });
              } catch (_) {}
            }
            if (active && metrics.length > 0) {
              useBasket.getState().updateFile(file.id, { pageMetrics: metrics, pages: doc.numPages });
            }
          }
        })(), 15000);
      } catch (err: any) {
        console.warn('PDF preview error:', err);
        if (active) setPreviewTimedOut(true);
      } finally {
        if (active) setLoading(false);
      }
    }

    loadPdf();
    return () => { active = false; };
  }, [raw, isPdf]);

  // 2. Render selected PDF page to Canvas
  useEffect(() => {
    if (!pdfDoc || !canvasRef.current || !isPdf) return;
    let renderTask: any = null;

    async function renderPage() {
      try {
        const safePage = Math.min(Math.max(1, page), pdfDoc.numPages || 1);
        const pageObj = await pdfDoc.getPage(safePage);
        const canvas = canvasRef.current;
        if (!canvas) return;

        const dpr = typeof window !== 'undefined' ? Math.max(window.devicePixelRatio || 1, 2) : 2;
        const scale = Math.max(2.0, dpr * 1.25);
        const viewport = pageObj.getViewport({ scale });
        canvas.height = Math.round(viewport.height);
        canvas.width = Math.round(viewport.width);

        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;

        renderTask = pageObj.render({ canvasContext: ctx, viewport });
        await renderTask.promise;
        setRendered(true);

        try {
          const imgData = ctx.getImageData(0, 0, Math.min(canvas.width, 100), Math.min(canvas.height, 100)).data;
          let darkPixels = 0;
          for (let i = 0; i < imgData.length; i += 4) {
            const r = imgData[i], g = imgData[i + 1], b = imgData[i + 2];
            if (r < 235 || g < 235 || b < 235) darkPixels++;
          }
          setIsBlankPage(darkPixels < 5);
        } catch (_) {}
      } catch (err: any) {
        if (err?.name !== 'RenderingCancelledException') {
          console.warn('Page render error:', err);
        }
      }
    }

    renderPage();
    return () => {
      if (renderTask) renderTask.cancel();
    };
  }, [pdfDoc, page, isPdf]);

  // 3. Load PPTX, PPT, or DOCX
  useEffect(() => {
    if (!raw || (!isPpt && !isDoc)) return;
    let active = true;

    async function loadOffice() {
      setLoading(true);
      try {
        const buf = await raw!.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const isZip = bytes[0] === 0x50 && bytes[1] === 0x4B;

        if (isPpt) {
          // 1. Try rendering full original visual PPTX slides via PptxViewer
          if (isZip && pptxContainerRef.current) {
            try {
              pptxContainerRef.current.style.display = 'block';
              pptxContainerRef.current.innerHTML = '';
              const { PptxViewer } = await import('@aiden0z/pptx-renderer');
              if (active) {
                const targetWidth = pptxContainerRef.current.clientWidth || 320;
                const viewer = await PptxViewer.open(buf, pptxContainerRef.current, {
                  renderMode: 'slide',
                  fitMode: 'contain',
                  width: targetWidth,
                  onSlideChange: (idx: number) => {
                    if (active) setPage(idx + 1);
                  }
                });
                if (active) {
                  pptxViewerRef.current = viewer;
                  const count = viewer.slideCount;
                  if (count > 0) {
                    setTotalPages(count);
                    setHasPptxRendered(true);
                    if (file.pages !== count) {
                      useBasket.getState().updateFile(file.id, { pages: count });
                    }
                  }
                }
              }
            } catch (err) {
              console.warn('PptxViewer visual render error, using fallback layout:', err);
              if (pptxContainerRef.current) pptxContainerRef.current.style.display = 'none';
            }
          }

          const parsedSlides: { title: string; bullets: string[] }[] = [];
          const slideMetrics: { pageNumber: number; width: number; height: number; rotation: number }[] = [];

          if (isZip) {
            const JSZip = (await import('jszip')).default;
            const zip = await withTimeout(JSZip.loadAsync(buf), 15000, 'Office document reading timed out');
            checkZipSafety(zip, buf.byteLength);

            // 1. Detect base presentation slide dimensions (e.g. 16:9 vs 4:3)
            let baseSlideW = 320;
            let baseSlideH = 180;
            const presKey = Object.keys(zip.files).find(k => k.replace(/\\/g, '/').toLowerCase().endsWith('ppt/presentation.xml'));
            if (presKey) {
              const presText = await zip.files[presKey].async('text');
              const cxMatch = presText.match(/cx="(\d+)"[^>]*cy="(\d+)"/i) || presText.match(/cy="(\d+)"[^>]*cx="(\d+)"/i);
              if (cxMatch) {
                const cx = parseInt(cxMatch[1], 10);
                const cy = parseInt(cxMatch[2], 10);
                if (cx && cy) {
                  baseSlideW = cx / 36000;
                  baseSlideH = cy / 36000;
                }
              }
            }

            // Check for thumbnail
            const thumbKey = Object.keys(zip.files).find(k => /docprops[\\/]thumbnail\.(jpe?g|png)$/i.test(k));
            if (thumbKey) {
              const blob = await zip.files[thumbKey].async('blob');
              if (active) setOfficeThumb(URL.createObjectURL(blob));
            }

            // Find all slide XML files (normalizing both Windows \ and Unix /)
            const slideKeys = Object.keys(zip.files)
              .filter(k => {
                const norm = k.replace(/\\/g, '/').toLowerCase();
                return norm.includes('/slides/') && norm.endsWith('.xml') && !norm.includes('_rels') && !norm.includes('slidelayout') && !norm.includes('slidemaster');
              })
              .sort((a, b) => {
                const numA = parseInt(a.match(/slide.*?(\d+)/i)?.[1] || '0', 10);
                const numB = parseInt(b.match(/slide.*?(\d+)/i)?.[1] || '0', 10);
                return numA - numB;
              });

            for (let idx = 0; idx < slideKeys.length; idx++) {
              const key = slideKeys[idx];
              const xml = await zip.files[key].async('text');

              // Detect per-slide rotation or transform
              let rot = 0;
              const rotMatch = xml.match(/rot="(\d+)"/);
              if (rotMatch) {
                rot = Math.round(parseInt(rotMatch[1], 10) / 60000) % 360;
              }
              const isSwapped = rot === 90 || rot === 270;
              slideMetrics.push({
                pageNumber: idx + 1,
                width: isSwapped ? baseSlideH : baseSlideW,
                height: isSwapped ? baseSlideW : baseSlideH,
                rotation: rot
              });
              
              // Extract paragraph by paragraph
              const pMatches = Array.from(xml.matchAll(/<a:p[^>]*>([\s\S]*?)<\/a:p>/gi));
              const paragraphs: string[] = [];
              for (const p of pMatches) {
                const text = Array.from(p[1].matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)).map(m => m[1]).join('').trim();
                if (text) paragraphs.push(text);
              }

              // Fallback to all <a:t> if paragraph matching didn't yield text
              if (paragraphs.length === 0) {
                const allT = Array.from(xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)).map(m => m[1].trim()).filter(Boolean);
                if (allT.length > 0) paragraphs.push(...allT);
              }

              const title = paragraphs[0] || `Slide ${idx + 1}`;
              const bullets = paragraphs.slice(1, 8);
              parsedSlides.push({ title, bullets });
            }

            // Fallback: Check presentation.xml or Content_Types if slideKeys was empty
            if (parsedSlides.length === 0) {
              let total = 0;
              const presKey = Object.keys(zip.files).find(k => k.replace(/\\/g, '/').toLowerCase().endsWith('ppt/presentation.xml'));
              if (presKey) {
                const text = await zip.files[presKey].async('text');
                total = (text.match(/<[^:]*:?sldId[\s>]/gi) || []).length;
              }
              if (!total) {
                const ctKey = Object.keys(zip.files).find(k => k.replace(/\\/g, '/').toLowerCase().endsWith('[content_types].xml'));
                if (ctKey) {
                  const text = await zip.files[ctKey].async('text');
                  total = (text.match(/application\/vnd\.openxmlformats-officedocument\.presentationml\.slide\+xml/gi) || []).length;
                }
              }
              const count = Math.max(total, file.pages || 1);
              for (let i = 1; i <= count; i++) {
                parsedSlides.push({ title: `Slide ${i}`, bullets: [`Presentation slide ${i} of ${count}`] });
              }
            }
          } else {
            // Binary .ppt (OLE2)
            let slideCount = file.pages || 1;
            const texts: string[] = [];

            try {
              const CFB = (await import('cfb')).default || (await import('cfb'));
              const cfb = CFB.read(bytes, { type: 'array' });
              
              // DocumentSummaryInformation stream for slide count
              const docSum = cfb.FileIndex.find((f: any) => f.name.includes('DocumentSummaryInformation'));
              if (docSum && docSum.content) {
                const stream = new Uint8Array(docSum.content);
                for (let i = 0; i < stream.length - 8; i++) {
                  if (stream[i] === 0x10 && stream[i+1] === 0x00 && stream[i+2] === 0x00 && stream[i+3] === 0x00) {
                    const propOffset = stream[i+4] | (stream[i+5] << 8) | (stream[i+6] << 16) | (stream[i+7] << 24);
                    if (propOffset > 0 && propOffset < stream.length - 8) {
                      const valType = stream[propOffset] | (stream[propOffset+1] << 8);
                      if (valType === 3) {
                        const c = stream[propOffset+4] | (stream[propOffset+5] << 8) | (stream[propOffset+6] << 16) | (stream[propOffset+7] << 24);
                        if (c > 0 && c < 1000) slideCount = c;
                      }
                    }
                  }
                }
              }

              // PowerPoint Document stream
              const pptDoc = cfb.FileIndex.find((f: any) => f.name.includes('PowerPoint Document'));
              if (pptDoc && pptDoc.content) {
                const docStream = new Uint8Array(pptDoc.content);
                let persistCount = 0;
                for (let i = 0; i < docStream.length - 8; i++) {
                  const recType = docStream[i+2] | (docStream[i+3] << 8);
                  if (recType === 0x03F8) persistCount++;
                }
                if (persistCount > 0) slideCount = persistCount;

                for (let i = 0; i < docStream.length - 8; i++) {
                  const recType = docStream[i+2] | (docStream[i+3] << 8);
                  const recLen = docStream[i+4] | (docStream[i+5] << 8) | (docStream[i+6] << 16) | (docStream[i+7] << 24);
                  if (recLen > 0 && recLen < 4000 && (i + 8 + recLen) <= docStream.length) {
                    if (recType === 0x0FA8) {
                      let str = '';
                      for (let j = 0; j < recLen; j++) {
                        const c = docStream[i + 8 + j];
                        if (c >= 32 && c <= 126) str += String.fromCharCode(c);
                        else if (c === 10 || c === 13) str += ' ';
                      }
                      if (str.trim().length > 3) texts.push(str.trim());
                    } else if (recType === 0x0FA0) {
                      let str = '';
                      for (let j = 0; j < recLen; j += 2) {
                        const code = docStream[i + 8 + j] | (docStream[i + 8 + j + 1] << 8);
                        if (code >= 32 && code <= 126) str += String.fromCharCode(code);
                        else if (code === 10 || code === 13) str += ' ';
                      }
                      if (str.trim().length > 3) texts.push(str.trim());
                    }
                  }
                }
              }
            } catch (err) {
              console.warn('Binary ppt preview error:', err);
            }

            const textPerSlide = Math.max(1, Math.ceil(texts.length / slideCount));
            for (let i = 0; i < slideCount; i++) {
              const chunk = texts.slice(i * textPerSlide, (i + 1) * textPerSlide);
              const title = chunk[0] || `Slide ${i + 1}`;
              const bullets = chunk.slice(1, 6);
              parsedSlides.push({ title, bullets });
            }
          }

          if (active && parsedSlides.length > 0) {
            setOfficeSlides(parsedSlides);
            setTotalPages(parsedSlides.length);
            useBasket.getState().updateFile(file.id, {
              pages: parsedSlides.length,
              pageMetrics: slideMetrics.length > 0 ? slideMetrics : undefined
            });
          }
        } else if (isDoc) {
          // Read word/document.xml
          const JSZip = (await import('jszip')).default;
          const zip = await withTimeout(JSZip.loadAsync(buf), 15000, 'Office document reading timed out');
          checkZipSafety(zip, buf.byteLength);
          const docKey = Object.keys(zip.files).find(k => k.replace(/\\/g, '/').toLowerCase().endsWith('word/document.xml'));
          if (docKey) {
            const xml = await zip.files[docKey].async('text');
            const pMatches = Array.from(xml.matchAll(/<w:p[^>]*>([\s\S]*?)<\/w:p>/gi));
            const paragraphs: string[] = [];
            for (const p of pMatches) {
              const text = Array.from(p[1].matchAll(/<w:t[^>]*>(.*?)<\/w:t>/gi)).map(m => m[1]).join('');
              if (text.trim()) paragraphs.push(text.trim());
            }

            const pages: string[][] = [];
            for (let i = 0; i < paragraphs.length; i += 4) {
              pages.push(paragraphs.slice(i, i + 4));
            }
            if (pages.length === 0) pages.push([file.name]);

            if (active) {
              setOfficePages(pages);
              setTotalPages(pages.length);
              if (file.pages !== pages.length) {
                useBasket.getState().updateFile(file.id, { pages: pages.length });
              }
            }
          }
        }
      } catch (err: any) {
        console.warn('Office preview error:', err);
        if (err?.message?.includes('Zip bomb') || err?.message?.includes('timed out')) {
          if (active) setOfficeSecurityError(err.message);
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    loadOffice();
    return () => { active = false; };
  }, [raw, isPpt, isDoc]);

  // Synchronize slide changes with PptxViewer
  useEffect(() => {
    if (pptxViewerRef.current && hasPptxRendered) {
      try {
        pptxViewerRef.current.goToSlide(page - 1);
      } catch (e) {
        console.warn('Failed to switch slide:', e);
      }
    }
  }, [page, hasPptxRendered]);

  // Calculate current page metric & rotation
  const settings = file.settings || ({} as any);
  const currentMetric = file.pageMetrics?.[page - 1];
  const currentRot = (((settings.pageRotations?.[page] ?? currentMetric?.rotation ?? 0) % 360) + 360) % 360;
  const isPageLandscape = currentMetric
    ? ((currentRot === 90 || currentRot === 270) ? currentMetric.width <= currentMetric.height : currentMetric.width >= currentMetric.height)
    : isPpt;

  // Selected orientation & layout mode
  const selectedOrientation = s.orientation ?? 'auto';
  const effectiveIsLandscape = selectedOrientation === 'landscape'
    ? true
    : selectedOrientation === 'portrait'
      ? false
      : isPageLandscape;
  const selectedLayout = s.layout ?? (s.booklet ? 'booklet' : 'standard');

  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(() => instantPagePreview || null);
  useEffect(() => {
    if (instantPagePreview) {
      setPreviewImageUrl(instantPagePreview);
      setLoading(false);
      return;
    }
    if (!isPdf && (file as any).isPhotoSheet && (file as any).previewUrl) {
      setPreviewImageUrl((file as any).previewUrl);
      setLoading(false);
      return;
    }
    if (!raw || !isImage) return;
    const url = URL.createObjectURL(raw);
    setPreviewImageUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [raw, isImage, instantPagePreview, (file as any).isPhotoSheet, (file as any).previewUrl]);

  // Detect mixed slide sizes
  const portraitPages = (file.pageMetrics || []).filter(m => {
    const rot = (((settings.pageRotations?.[m.pageNumber] ?? m.rotation ?? 0) % 360) + 360) % 360;
    const isWider = m.width >= m.height;
    return (rot === 90 || rot === 270) ? isWider : !isWider;
  }).map(m => m.pageNumber);
  const isMixed = file.pageMetrics && file.pageMetrics.length > 1 && portraitPages.length > 0 && portraitPages.length < file.pageMetrics.length;

  const handleRotateCurrentPage = () => {
    const nextRot = (currentRot + 90) % 360;
    const nextRotations = { ...(settings.pageRotations || {}), [page]: nextRot };
    useBasket.getState().updateFile(file.id, {
      settings: { ...settings, pageRotations: nextRotations }
    });
  };

  // Live CSS filter: Grayscale + high contrast for B&W, natural for Colour
  const filterStyle = isBW
    ? 'grayscale(100%) contrast(140%) brightness(102%)'
    : 'none';

  const renderSlot = (slotPageNum: number) => {
    if (slotPageNum > totalPages) {
      return (
        <div style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#f8fafc',
          borderRadius: 4,
          color: '#94a3b8',
          fontSize: 10,
          fontWeight: 600,
          border: '1px dashed #cbd5e1'
        }}>
          Empty slot
        </div>
      );
    }
    const isSlotColor = (s.colorMode === 'color' || s.colorMode === 'colour')
      ? true
      : s.colorMode === 'bw'
        ? false
        : isCustom
          ? customColorPages.includes(slotPageNum)
          : (file.colorPages ? slotPageNum <= file.colorPages : false);

    const slotMetric = file.pageMetrics?.[slotPageNum - 1];
    const slotRot = ((file.settings.pageRotations?.[slotPageNum] ?? slotMetric?.rotation ?? 0) % 360 + 360) % 360;

    return (
      <DocumentPageSlot
        file={file}
        pageNumber={slotPageNum}
        rotation={slotRot}
        isColour={isSlotColor}
        onPageCountDiscovered={(discoveredCount) => {
          if (discoveredCount > 0 && discoveredCount !== totalPages) {
            setTotalPages(discoveredCount);
          }
        }}
      />
    );
  };

  const isSheetWide = effectiveIsLandscape || selectedLayout === 'booklet' || (s.nUp ?? 1) === 2;

  return (
    <div style={{
      background: '#f8fafc',
      border: '1.5px solid #e2e8f0',
      borderRadius: 14,
      padding: '16px',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: 12
    }}>
      {/* Top Preview Status */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', fontSize: 11, fontWeight: 700, color: '#64748b' }}>
        <span>{isPhotoSheet ? 'PHOTO PRINT PREVIEW' : 'DOCUMENT PREVIEW'}</span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{
            background: isBW ? '#e2e8f0' : '#dbeafe',
            color: isBW ? '#334155' : '#1d4ed8',
            padding: '2px 8px',
            borderRadius: 6,
            fontSize: 10,
            fontWeight: 800
          }}>
            {isBW ? 'B&W' : 'Colour'}
          </span>
          <span style={{
            background: '#f1f5f9',
            color: '#334155',
            padding: '2px 8px',
            borderRadius: 6,
            fontSize: 10,
            fontWeight: 800
          }}>
            {effectiveIsLandscape ? 'Landscape' : 'Portrait'}
          </span>
          {s.paper === 'A3' && (
            <span style={{
              background: '#fef08a',
              color: '#854d0e',
              border: '1px solid #facc15',
              padding: '2px 8px',
              borderRadius: 6,
              fontSize: 10,
              fontWeight: 800
            }}>
              📐 A3 Large
            </span>
          )}
          {isImage && (
            <span style={{
              background: (s.imageFit === 'fill' || (s as any).fit === 'fill') ? '#fef3c7' : '#ecfdf5',
              color: (s.imageFit === 'fill' || (s as any).fit === 'fill') ? '#b45309' : '#047857',
              padding: '2px 8px',
              borderRadius: 6,
              fontSize: 10,
              fontWeight: 800
            }}>
              {(s.imageFit === 'fill' || (s as any).fit === 'fill') ? 'Full Sheet' : 'Fitted to Paper'}
            </span>
          )}
          {!isImage && selectedLayout !== 'standard' && (
            <span style={{
              background: '#fef3c7',
              color: '#b45309',
              padding: '2px 8px',
              borderRadius: 6,
              fontSize: 10,
              fontWeight: 800
            }}>
              {selectedLayout === 'handout' ? 'Handout' : 'Booklet'}
            </span>
          )}
          {!isImage && (s.nUp ?? 1) > 1 && (
            <span style={{
              background: '#e0f2fe',
              color: '#0369a1',
              padding: '2px 8px',
              borderRadius: 6,
              fontSize: 10,
              fontWeight: 800
            }}>
              {s.nUp}-Up
            </span>
          )}
          {!isImage && (
            <span style={{
              background: isDouble ? '#dcfce7' : '#f1f5f9',
              color: isDouble ? '#166534' : '#475569',
              padding: '2px 8px',
              borderRadius: 6,
              fontSize: 10,
              fontWeight: 800,
              border: `1px solid ${isDouble ? '#bbf7d0' : '#e2e8f0'}`
            }}>
              {isDouble ? '2-2 Back-to-Back' : '1-1 Single-Sided'}
            </span>
          )}
        </div>
      </div>

      {/* Mixed Slide Sizes Info Note */}
      {isMixed && (
        <div style={{
          fontSize: 11,
          background: '#eff6ff',
          color: '#1d4ed8',
          padding: '6px 10px',
          borderRadius: 6,
          border: '1px solid #bfdbfe',
          width: '100%',
          boxSizing: 'border-box',
          lineHeight: 1.4
        }}>
          ℹ️ Slide{portraitPages.length > 1 ? 's' : ''} {portraitPages.slice(0, 5).join(', ')}{portraitPages.length > 5 ? '…' : ''} {portraitPages.length > 1 ? 'are' : 'is'} portrait; we will fit them automatically.
        </div>
      )}

      {/* Security or parsing warning */}
      {officeSecurityError && (
        <div style={{
          fontSize: 11,
          background: '#fef2f2',
          color: '#b91c1c',
          padding: '6px 10px',
          borderRadius: 6,
          border: '1px solid #fecaca',
          width: '100%',
          boxSizing: 'border-box',
          lineHeight: 1.4
        }}>
          {officeSecurityError}
        </div>
      )}

      {/* Timeout warning */}
      {previewTimedOut && (
        <div style={{
          fontSize: 11,
          background: '#fffbeb',
          color: '#b45309',
          padding: '6px 10px',
          borderRadius: 6,
          border: '1px solid #fde68a',
          width: '100%',
          boxSizing: 'border-box',
          lineHeight: 1.4
        }}>
          Preview generation timed out. The file will still print correctly.
        </div>
      )}

      {/* Main Preview Screen (Dynamically adjusts aspect ratio to reflect Orientation & Layout — click to open full preview) */}
      <div
        onClick={() => {
          if (go) {
            useBasket.getState().setActiveFileId(file.id);
            go('preview');
          }
        }}
        title={go ? 'Tap to open full merged Print Preview' : undefined}
        style={{
        position: 'relative',
        cursor: go ? 'pointer' : 'default',
        width: '100%',
        margin: '0 auto',
        maxWidth: (isPhotoSheet && ((file as any).photoLayout?.includes('Square') || (file as any).photoLayout?.includes('8x8') || (file as any).photoLayout?.includes('8×8') || (s as any).photoSize === '8x8'))
          ? 280
          : (isPhotoSheet && (s.paper === '4x6' || (file as any).photoLayout?.toLowerCase().includes('passport') || (file as any).photoLayout?.includes('4x6') || (file as any).photoLayout?.includes('4×6') || (s as any).photoSize === '4x6' || (s as any).photoSize === 'passport'))
          ? (isSheetWide ? 330 : 220)
          : isSheetWide ? (s.paper === 'A3' ? 350 : 320) : (s.paper === 'A3' ? 270 : 240),
        aspectRatio: (isPhotoSheet && ((file as any).photoLayout?.includes('Square') || (file as any).photoLayout?.includes('8x8') || (file as any).photoLayout?.includes('8×8') || (s as any).photoSize === '8x8'))
          ? '1 / 1'
          : (isPhotoSheet && (s.paper === '4x6' || (file as any).photoLayout?.toLowerCase().includes('passport') || (file as any).photoLayout?.includes('4x6') || (file as any).photoLayout?.includes('4×6') || (s as any).photoSize === '4x6' || (s as any).photoSize === 'passport'))
          ? (isSheetWide ? '1.5 / 1' : '1 / 1.5')
          : isSheetWide ? '297 / 210' : '210 / 297',
        background: '#fff',
        borderRadius: 6,
        border: s.paper === 'A3' ? '2px solid #ca8a04' : '1.5px solid #cbd5e1',
        boxShadow: isDouble
          ? '0 6px 18px rgba(15, 23, 42, 0.10)'
          : '0 4px 14px rgba(15, 23, 42, 0.08)',
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: isPhotoSheet ? 0 : 10,
        transition: 'all 0.25s ease',
        boxSizing: 'border-box'
      }}>
        {/* A3 Large Sheet Watermark Badge */}
        {s.paper === 'A3' && (
          <div style={{
            position: 'absolute',
            top: 8,
            left: 8,
            background: 'rgba(15, 23, 42, 0.88)',
            color: '#fde047',
            padding: '2px 7px',
            borderRadius: 5,
            fontSize: 9,
            fontWeight: 800,
            letterSpacing: 0.6,
            zIndex: 15,
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: 4
          }}>
            <span>📐 A3</span>
            <span style={{ opacity: 0.8, fontWeight: 500 }}>297×420 mm</span>
          </div>
        )}
        {/* ── Imposition Rendering based on Layout Mode ── */}
        {selectedLayout === 'handout' ? (
          <div style={{
            display: 'flex',
            width: '100%',
            height: '100%',
            padding: '12px 14px',
            boxSizing: 'border-box',
            alignItems: 'center',
            gap: 12,
            background: '#ffffff'
          }}>
            <div style={{
              flex: '1.2',
              height: '85%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: '1px solid #cbd5e1',
              borderRadius: 6,
              background: '#f8fafc',
              overflow: 'hidden',
              padding: 4
            }}>
              {renderSlot(page)}
            </div>
            <div style={{
              flex: '1',
              height: '80%',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-around',
              padding: '6px 0',
              boxSizing: 'border-box'
            }}>
              <div style={{ fontSize: 9, fontWeight: 800, color: '#94a3b8', letterSpacing: 1.2 }}>HANDOUT NOTES</div>
              <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
              <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
              <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
              <div style={{ borderBottom: '1.5px dashed #94a3b8', width: '100%' }} />
            </div>
          </div>
        ) : selectedLayout === 'booklet' ? (
          <div style={{
            position: 'relative',
            display: 'flex',
            width: '100%',
            height: '100%',
            padding: '10px 12px',
            boxSizing: 'border-box',
            alignItems: 'stretch',
            gap: 8,
            background: '#ffffff'
          }}>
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
                top: 6,
                left: -20,
                fontSize: 8,
                fontWeight: 800,
                color: '#64748b',
                background: 'rgba(255,255,255,0.95)',
                padding: '1px 4px',
                borderRadius: 3,
                border: '1px solid #cbd5e1'
              }}>
                FOLD
              </span>
            </div>
            <div style={{
              flex: 1,
              border: '1px solid #e2e8f0',
              borderRadius: 6,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
              padding: 4
            }}>
              {renderSlot(page)}
            </div>
            <div style={{
              flex: 1,
              border: '1px solid #e2e8f0',
              borderRadius: 6,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
              padding: 4
            }}>
              {renderSlot(page + 1)}
            </div>
          </div>
        ) : (s.nUp ?? 1) === 2 ? (
          <div style={{
            display: 'flex',
            width: '100%',
            height: '100%',
            padding: '10px 12px',
            boxSizing: 'border-box',
            alignItems: 'center',
            gap: 8,
            background: '#ffffff'
          }}>
            <div style={{ flex: 1, border: '1px solid #cbd5e1', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', height: '90%', padding: 4 }}>
              {renderSlot(page)}
            </div>
            <div style={{ flex: 1, border: '1px solid #cbd5e1', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', height: '90%', padding: 4 }}>
              {renderSlot(page + 1)}
            </div>
          </div>
        ) : (s.nUp ?? 1) === 4 ? (
          <div style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 6,
            width: '100%',
            height: '100%',
            padding: '8px 10px',
            boxSizing: 'border-box'
          }}>
            <div style={{ border: '1px solid #cbd5e1', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', padding: 2 }}>
              {renderSlot(page)}
            </div>
            <div style={{ border: '1px solid #cbd5e1', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', padding: 2 }}>
              {renderSlot(page + 1)}
            </div>
            <div style={{ border: '1px solid #cbd5e1', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', padding: 2 }}>
              {renderSlot(page + 2)}
            </div>
            <div style={{ border: '1px solid #cbd5e1', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', padding: 2 }}>
              {renderSlot(page + 3)}
            </div>
          </div>
        ) : (
          <div style={{
            width: '100%',
            height: '100%',
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            background: '#ffffff'
          }}>
            {/* 1. PDF Canvas Preview */}
            {isPdf && (
              <canvas
                ref={canvasRef}
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  width: 'auto',
                  height: 'auto',
                  margin: 'auto',
                  display: rendered ? 'block' : 'none',
                  objectFit: 'contain',
                  imageRendering: 'auto',
                  filter: filterStyle,
                  transform: currentRot ? `rotate(${currentRot}deg)` : undefined,
                  transition: 'transform 0.2s ease'
                }}
              />
            )}
            {isPdf && !rendered && (
              <div style={{
                width: '100%',
                height: '100%',
                background: isBW ? '#f8fafc' : 'linear-gradient(135deg, #f0fdf4 0%, #dbeafe 100%)',
                borderRadius: 4,
                border: '1px solid #e2e8f0',
                padding: '12px',
                boxSizing: 'border-box',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                filter: filterStyle
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 9, fontWeight: 800, color: '#475569' }}>PAGE {page}</span>
                  <span style={{ fontSize: 8, background: '#e2e8f0', padding: '1px 5px', borderRadius: 3, fontWeight: 700 }}>
                    {isBW ? 'B&W' : 'Colour'}
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center', justifyContent: 'center' }}>
                  <span style={{ fontSize: 20 }}>📄</span>
                  <span style={{ fontSize: 10, color: '#64748b', fontWeight: 600 }}>Loading preview…</span>
                </div>
                <div style={{ fontSize: 8, color: '#94a3b8', textAlign: 'right' }}>{file.name}</div>
              </div>
            )}

            {/* 2. Real Image Preview */}
            {isImage && previewImageUrl && (
              <img
                src={previewImageUrl}
                alt="Document preview"
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth && img.naturalHeight && (!file.pageMetrics || !file.pageMetrics[0])) {
                    useBasket.getState().updateFile(file.id, {
                      pageMetrics: [{ pageNumber: 1, width: img.naturalWidth, height: img.naturalHeight, rotation: 0 }]
                    });
                  }
                }}
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  width: (s.imageFit === 'fill' || (s as any).fit === 'fill') ? '100%' : 'auto',
                  height: (s.imageFit === 'fill' || (s as any).fit === 'fill') ? '100%' : 'auto',
                  display: 'block',
                  margin: 'auto',
                  objectFit: (s.imageFit === 'fill' || (s as any).fit === 'fill') ? 'cover' : 'contain',
                  objectPosition: 'center',
                  imageRendering: 'high-quality' as any,
                  WebkitBackfaceVisibility: 'hidden',
                  backfaceVisibility: 'hidden',
                  filter: filterStyle,
                  transform: currentRot ? `rotate(${currentRot}deg)` : undefined,
                  transition: 'filter 0.2s ease, transform 0.2s ease, object-fit 0.2s ease'
                }}
              />
            )}

            {/* 3. Real PPTX / PPT Slide Preview */}
            {isPpt && (
              <div style={{
                width: '100%',
                height: '100%',
                position: 'relative',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                filter: filterStyle,
                transform: currentRot ? `rotate(${currentRot}deg)` : undefined,
                transition: 'transform 0.2s ease'
              }}>
                <div
                  ref={pptxContainerRef}
                  style={{
                    width: '100%',
                    display: hasPptxRendered ? 'block' : 'none',
                    overflow: 'hidden',
                    borderRadius: 8
                  }}
                />
                {!hasPptxRendered && (
                  <div style={{
                    width: '94%',
                    aspectRatio: isPageLandscape ? '16/9' : '3/4',
                    background: isBW ? '#ffffff' : 'linear-gradient(135deg, #f8fafc 0%, #eff6ff 100%)',
                    border: '1.5px solid #cbd5e1',
                    borderRadius: 8,
                    padding: '14px 16px',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    boxSizing: 'border-box'
                  }}>
                    {officeThumb && page === 1 ? (
                      <img src={officeThumb} alt="Slide 1" style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 4 }} />
                    ) : (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1.5px solid #e2e8f0', paddingBottom: 6, marginBottom: 6 }}>
                          <div style={{ fontSize: 13, fontWeight: 800, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '80%' }}>
                            {officeSlides[page - 1]?.title || `Slide ${page}`}
                          </div>
                          <span style={{ fontSize: 10, fontWeight: 700, background: '#e2e8f0', padding: '2px 6px', borderRadius: 4, color: '#475569' }}>
                            {page}/{totalPages}
                          </span>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, padding: '4px 0' }}>
                          {(officeSlides[page - 1]?.bullets || ['Presentation slide notes and key points']).slice(0, 5).map((bullet, idx) => (
                            <div key={idx} style={{ fontSize: 11, color: '#334155', display: 'flex', gap: 6, lineHeight: 1.3 }}>
                              <span style={{ color: isBW ? '#64748b' : '#2563eb' }}>•</span>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{bullet}</span>
                            </div>
                          ))}
                        </div>
                        <div style={{ fontSize: 9, color: '#94a3b8', textAlign: 'right' }}>
                          {file.name}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 4. Real DOCX Document Preview */}
            {isDoc && (
              <div style={{
                width: '100%',
                height: '100%',
                background: '#ffffff',
                border: '1px solid #e2e8f0',
                borderRadius: 4,
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                boxSizing: 'border-box',
                filter: filterStyle,
                transform: currentRot ? `rotate(${currentRot}deg)` : undefined
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #e2e8f0', paddingBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 800, color: '#0f172a' }}>{file.name}</span>
                  <span style={{ fontSize: 10, fontWeight: 700, color: '#64748b', background: '#f1f5f9', padding: '1px 6px', borderRadius: 4 }}>P.{page}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, padding: '8px 0' }}>
                  {(officePages[page - 1] || ['Document text content preview']).map((p, idx) => (
                    <p key={idx} style={{ margin: 0, fontSize: 10, color: '#334155', lineHeight: 1.4, overflow: 'hidden', textOverflow: 'ellipsis', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical' }}>
                      {p}
                    </p>
                  ))}
                </div>
                <div style={{ fontSize: 8, color: '#94a3b8', textAlign: 'right' }}>PrintBK Document</div>
              </div>
            )}

            {/* 5. Loading overlay */}
            {loading && (
              <div style={{ position: 'absolute', inset: 0, background: 'rgba(255,255,255,0.85)', zIndex: 10, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                <div style={{ width: 28, height: 28, borderRadius: '50%', border: '3px solid #e2e8f0', borderTopColor: '#0f172a', animation: 'spin 0.8s linear infinite' }} />
                <span style={{ fontSize: 12, fontWeight: 700, color: '#0f172a' }}>Loading preview…</span>
              </div>
            )}

            {/* 6. Fallback if not PDF/Image/PPT/DOC or file restored without raw buffer */}
            {!isPdf && !isImage && !isPpt && !isDoc && !loading && (
              <div style={{ padding: 20, textAlign: 'center', color: '#64748b', fontSize: 12 }}>
                {file.name} · {file.pages} page{file.pages !== 1 ? 's' : ''}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Page by Page Slider Controls + Rotate Override */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, width: '100%', maxWidth: 320, justifyContent: 'space-between', flexWrap: 'wrap' }}>
        {(activeRangePages.length > 1 || totalPages > 1) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {(() => {
              const pos = activeRangePages.indexOf(page);
              const safePos = pos >= 0 ? pos : 0;
              const hasPrev = safePos > 0;
              const hasNext = safePos < activeRangePages.length - 1;
              return (
                <>
                  <button
                    onClick={() => hasPrev && setPage(activeRangePages[safePos - 1])}
                    disabled={!hasPrev}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 8,
                      border: '1.5px solid #cbd5e1',
                      background: !hasPrev ? '#f1f5f9' : '#fff',
                      color: !hasPrev ? '#94a3b8' : '#0f172a',
                      cursor: !hasPrev ? 'not-allowed' : 'pointer',
                      fontWeight: 700,
                      fontSize: 11
                    }}
                  >
                    ◀
                  </button>

                  <span style={{ fontSize: 11, fontWeight: 700, color: '#0f172a' }}>
                    {isCurrentPageBlankSeparator
                      ? `P.${page} Blank Sep.`
                      : isPpt
                        ? `Slide ${page}/${totalPages}`
                        : activeRangePages.length < totalPages
                          ? `P.${page} (${safePos + 1}/${activeRangePages.length})`
                          : `Page ${page}/${totalPages}`}
                  </span>

                  <button
                    onClick={() => hasNext && setPage(activeRangePages[safePos + 1])}
                    disabled={!hasNext}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 8,
                      border: '1.5px solid #cbd5e1',
                      background: !hasNext ? '#f1f5f9' : '#fff',
                      color: !hasNext ? '#94a3b8' : '#0f172a',
                      cursor: !hasNext ? 'not-allowed' : 'pointer',
                      fontWeight: 700,
                      fontSize: 11
                    }}
                  >
                    ▶
                  </button>
                </>
              );
            })()}
          </div>
        )}

        <button
          onClick={handleRotateCurrentPage}
          title="Rotate 90° clockwise"
          style={{
            padding: '6px 10px',
            borderRadius: 8,
            border: '1.5px solid #cbd5e1',
            background: '#fff',
            color: '#0f172a',
            cursor: 'pointer',
            fontSize: 11,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            gap: 4
          }}
        >
          ⟳ Rotate {currentRot > 0 ? `(${currentRot}°)` : ''}
        </button>

        {isCustom && (
          <button
            onClick={() => {
              const curSet = new Set(s.colorPlan?.colorPages || []);
              if (curSet.has(page)) curSet.delete(page);
              else curSet.add(page);
              const updated = Array.from(curSet).sort((a, b) => a - b);
              useBasket.getState().updateFile(file.id, {
                settings: {
                  ...s,
                  colorMode: 'custom',
                  colorPlan: { mode: 'custom', colorPages: updated }
                }
              });
            }}
            title={isCurrentPageColor ? "Switch this page to B&W" : "Switch this page to Colour"}
            style={{
              padding: '6px 10px',
              borderRadius: 8,
              border: isCurrentPageColor ? '1.5px solid #2563eb' : '1.5px solid #cbd5e1',
              background: isCurrentPageColor ? '#eff6ff' : '#fff',
              color: isCurrentPageColor ? '#1d4ed8' : '#0f172a',
              cursor: 'pointer',
              fontSize: 11,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              gap: 4
            }}
          >
            {isCurrentPageColor ? 'Colour Page' : 'Set Colour'}
          </button>
        )}
      </div>

      {/* Button to open Full Sheet Print Preview */}
      {go && (
        <button
          onClick={() => {
            useBasket.getState().setActiveFileId(file.id);
            go('preview');
          }}
          style={{
            width: '100%',
            maxWidth: 320,
            padding: '11px 14px',
            borderRadius: 10,
            border: '1.5px solid #0f172a',
            background: '#0f172a',
            color: '#fff',
            fontWeight: 800,
            fontSize: 13,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            boxShadow: '0 2px 8px rgba(15, 23, 42, 0.15)'
          }}
        >
          <span>🔍 Full Sheet Print Preview (300 DPI Ultra HD)</span>
        </button>
      )}

      {/* Live mode info text */}
      {(() => {
        const previewConfig = useShopConfig.getState().config;
        const previewRates = (previewConfig?.rates as any) || {};
        const pBw = previewRates.bw ?? 1.50;
        const pDuplex = previewRates.duplex ?? (previewRates.doubleSideDiscount ? Number((pBw * (1 - previewRates.doubleSideDiscount)).toFixed(2)) : 0.85);
        const pColor = previewRates.colour ?? previewRates.color ?? 8.00;
        const pA3Mult = previewRates.paperMultipliers?.A3 ?? 2;
        const a3Bw = pBw * pA3Mult;
        const a3Duplex = pDuplex * pA3Mult;
        const a3Color = pColor * pA3Mult;

        return (
          <div style={{ fontSize: 11, color: '#64748b', textAlign: 'center' }}>
            Previewing in <b>{
              s.colorMode === 'bw' ? `B&W (₹${pBw.toFixed(2)}/p single, ₹${pDuplex.toFixed(2)}/p double)` :
              (s.colorMode === 'color' || s.colorMode === 'colour') ? `Full Colour (₹${pColor.toFixed(2)}/p)` :
              isCustom ? `Custom Plan (${customColorPages.length} Colour @ ₹${pColor.toFixed(2)}, ${(file.pages || 1) - customColorPages.length} B&W)` :
              `B&W (₹${pBw.toFixed(2)}/p)`
            }</b>
          </div>
        );
      })()}
    </div>
  );
}

/* ─── Inline edit panel per file ────────────────── */
function FileCard({
  file,
  onUpdate,
  onRemove,
  onAddMore,
  go,
  isOpen,
  onToggleOpen
}: {
  file: PrintFile;
  onUpdate: (f: PrintFile) => void;
  onRemove: () => void;
  onAddMore?: () => void;
  go?: (screen: Screen) => void;
  isOpen?: boolean;
  onToggleOpen?: () => void;
}) {
  const [localOpen, setLocalOpen] = useState(true);
  const open = isOpen !== undefined ? isOpen : localOpen;
  const handleToggle = onToggleOpen || (() => setLocalOpen(o => !o));
  const s = file.settings;
  const upd = (patch: Partial<typeof s>) => onUpdate({ ...file, settings: { ...s, ...patch } });

  const pricing = usePricing();
  const line = pricing.lines.find(l => l.id === file.id);
  const [retryingUpload, setRetryingUpload] = useState(false);
  const raw = rawFileMap.get(file.id);
  const uploadError = (file as any).uploadError;

  const [customRangeText, setCustomRangeText] = useState((s.colorPlan?.colorPages || []).join(', '));
  const [customRangeError, setCustomRangeError] = useState<string | null>(null);
  const [pageRangeText, setPageRangeText] = useState((s.range && s.range !== 'all') ? s.range : '');
  const [pageRangeError, setPageRangeError] = useState<string | null>(null);
  const [editingSegId, setEditingSegId] = useState<string | null>(null);
  const [removingSegId, setRemovingSegId] = useState<string | null>(null);
  const [segRangeDraft, setSegRangeDraft] = useState<string>('');

  // Sync only if file id changes
  const prevFileId = useRef(file.id);
  useEffect(() => {
    if (prevFileId.current !== file.id) {
      prevFileId.current = file.id;
      setCustomRangeText((s.colorPlan?.colorPages || []).join(', '));
      setPageRangeText((s.range && s.range !== 'all') ? s.range : '');
    }
  }, [file.id]);

  const mergedSegments = ((file as any).mergedSegments as Array<{
    id: string;
    name: string;
    startPage: number;
    endPage: number;
    contentPages: number;
    separatorPage?: number;
    isPpt?: boolean;
  }> | undefined) || [];
  const separatorSet = new Set<number>(((file as any).separatorPages as number[] | undefined) || []);
  const billableTotalPages = Math.max(1, (file.pages || 1) - separatorSet.size);
  const selectedRangeRaw = parsePageRange(s.range || 'all', file.pages || 1).pages;
  const selectedBillableCount = selectedRangeRaw.filter(p => !separatorSet.has(p)).length;

  const handlePageRangeInput = (val: string) => {
    setPageRangeText(val);
    if (!val.trim()) {
      setPageRangeError(null);
      return;
    }
    const maxP = file.pages || 1;
    const isTypingSep = /[,\-\s]$/.test(val.trimEnd());
    const parsed = parsePageRange(val, maxP);
    if (parsed.pages.length === 0 && !isTypingSep) {
      setPageRangeError(`Enter pages between 1 and ${maxP} (e.g. 1-3, 5)`);
    } else {
      setPageRangeError(null);
      if (parsed.pages.length > 0) {
        upd({ range: val.trim() });
      }
    }
  };

  const handlePageRangeBlur = () => {
    const maxP = file.pages || 1;
    if (!pageRangeText.trim()) {
      setPageRangeError(null);
      upd({ range: 'all' });
      return;
    }
    const parsed = parsePageRange(pageRangeText, maxP);
    if (parsed.pages.length === 0) {
      setPageRangeError(`Please enter valid pages between 1 and ${maxP}`);
    } else {
      setPageRangeError(null);
      upd({ range: pageRangeText.trim() });
    }
  };

  const toggleSegmentColour = (segStart: number, segEnd: number) => {
    const maxP = file.pages || 1;
    const baseSet = new Set<number>(
      s.colorMode === 'color' || s.colorMode === 'colour'
        ? Array.from({ length: maxP }, (_, i) => i + 1).filter(p => !separatorSet.has(p))
        : s.colorMode === 'custom'
          ? (s.colorPlan?.colorPages || [])
          : []
    );
    const segPages: number[] = [];
    for (let p = segStart; p <= segEnd; p++) {
      if (!separatorSet.has(p)) segPages.push(p);
    }
    const allSegColour = segPages.length > 0 && segPages.every(p => baseSet.has(p));
    if (allSegColour) {
      segPages.forEach(p => baseSet.delete(p));
    } else {
      segPages.forEach(p => baseSet.add(p));
    }
    const nextColorPages = Array.from(baseSet).sort((a, b) => a - b);
    setCustomRangeText(nextColorPages.join(', '));
    setCustomRangeError(null);
    if (nextColorPages.length === 0) {
      upd({ colorMode: 'bw', colorPlan: { mode: 'bw', colorPages: [] } });
    } else if (nextColorPages.length >= billableTotalPages) {
      upd({ colorMode: 'color', colorPlan: { mode: 'colour', colorPages: nextColorPages } });
    } else {
      upd({ colorMode: 'custom', colorPlan: { mode: 'custom', colorPages: nextColorPages } });
    }
  };

  const handleRemoveMergedSegment = async (segId: string) => {
    const remainingSegs = mergedSegments.filter((sg) => sg.id !== segId);
    if (remainingSegs.length === 0) {
      onRemove();
      notify('Document removed');
      return;
    }
    const targetRaw = raw || (await ensureFileInMemory(file, rawFileMap));
    if (!targetRaw) {
      notify('Unable to load merged file to remove document');
      return;
    }
    setRemovingSegId(segId);
    try {
      const srcDoc = await PDFDocument.load(await targetRaw.arrayBuffer());
      const nextDoc = await PDFDocument.create();
      const oldColorSet = new Set<number>(
        s.colorMode === 'color' || s.colorMode === 'colour'
          ? Array.from({ length: file.pages || 1 }, (_, i) => i + 1)
          : (s.colorPlan?.colorPages || [])
      );
      const hasCustomPrintRange = Boolean(s.range && s.range !== 'all');
      const oldSelectedSet = hasCustomPrintRange
        ? new Set<number>(parsePageRange(String(s.range), file.pages || 1).pages)
        : null;
      const nextColorPages: number[] = [];
      const nextSelectedPages: number[] = [];
      const nextSegs: typeof mergedSegments = [];
      let pageCursor = 1;

      for (const seg of remainingSegs) {
        const indices: number[] = [];
        for (let p = seg.startPage; p <= seg.endPage; p++) {
          if (p >= 1 && p <= srcDoc.getPageCount()) indices.push(p - 1);
        }
        const copied = indices.length > 0 ? await nextDoc.copyPages(srcDoc, indices) : [];
        const newStart = pageCursor;
        for (let k = 0; k < copied.length; k++) {
          nextDoc.addPage(copied[k]);
          const oldPageNum = seg.startPage + k;
          if (oldColorSet.has(oldPageNum)) {
            nextColorPages.push(pageCursor);
          }
          if (!oldSelectedSet || oldSelectedSet.has(oldPageNum)) {
            nextSelectedPages.push(pageCursor);
          }
          pageCursor++;
        }
        const newEnd = Math.max(newStart, pageCursor - 1);
        nextSegs.push({
          ...seg,
          startPage: newStart,
          endPage: newEnd,
          contentPages: copied.length,
        });
      }

      const nextBytes = await nextDoc.save();
      const nextTotal = nextDoc.getPageCount();
      const nextFilename = nextSegs.length === 1
        ? nextSegs[0].name
        : `Merged-${nextSegs.length}-Docs.pdf`;
      const rebuiltFile = new File([new Uint8Array(nextBytes)], nextFilename, { type: 'application/pdf' });
      rawFileMap.set(file.id, rebuiltFile);
      saveFileBlob(file.id, rebuiltFile).catch(() => {});

      let nextCloudId = (file as any).cloudId;
      try {
        const uploaded = await api.uploadFile(rebuiltFile);
        if (uploaded?.cloudId) nextCloudId = uploaded.cloudId;
      } catch (_) {}

      const nextColorMode = nextColorPages.length === 0
        ? 'bw'
        : nextColorPages.length >= nextTotal
          ? 'color'
          : 'custom';
      const nextColorPlan = nextColorMode === 'bw'
        ? { mode: 'bw' as const, colorPages: [] }
        : nextColorMode === 'color'
          ? { mode: 'colour' as const, colorPages: nextColorPages }
          : { mode: 'custom' as const, colorPages: nextColorPages };

      const formatCompactRange = (nums: number[]): string => {
        if (nums.length === 0) return 'all';
        const sorted = Array.from(new Set(nums)).sort((a, b) => a - b);
        const parts: string[] = [];
        let runStart = sorted[0];
        let prev = sorted[0];
        for (let i = 1; i < sorted.length; i++) {
          if (sorted[i] === prev + 1) {
            prev = sorted[i];
          } else {
            parts.push(runStart === prev ? `${runStart}` : `${runStart}-${prev}`);
            runStart = sorted[i];
            prev = sorted[i];
          }
        }
        parts.push(runStart === prev ? `${runStart}` : `${runStart}-${prev}`);
        return parts.join(', ');
      };
      const nextRange = (!oldSelectedSet || nextSelectedPages.length === 0 || nextSelectedPages.length >= nextTotal)
        ? 'all'
        : formatCompactRange(nextSelectedPages);

      setEditingSegId(null);
      setPageRangeText(nextRange === 'all' ? '' : nextRange);
      setCustomRangeText(nextColorPages.join(', '));
      onUpdate({
        ...file,
        name: nextFilename,
        size: rebuiltFile.size,
        pages: nextTotal,
        cloudId: nextCloudId,
        mergedSegments: nextSegs,
        isMergedDocument: nextSegs.length > 1,
        settings: {
          ...s,
          range: nextRange,
          colorMode: nextColorMode,
          colorPlan: nextColorPlan,
        },
      } as any);
      notify(nextSegs.length === 1 ? `Removed file — kept ${nextFilename}` : `Removed file — ${nextSegs.length} docs remaining`);
    } catch (err: any) {
      notify(err?.message || 'Could not remove file from merged document');
    } finally {
      setRemovingSegId(null);
    }
  };

  const handleApplySegmentRange = (seg: { startPage: number; endPage: number; contentPages: number }, rawDraft: string) => {
    const clean = rawDraft.trim();
    const totalP = file.pages || 1;
    const currentSelected = (s.range && s.range !== 'all')
      ? parsePageRange(String(s.range), totalP).pages
      : Array.from({ length: totalP }, (_, i) => i + 1);
    const otherPages = currentSelected.filter(p => p < seg.startPage || p > seg.endPage);

    let localPages: number[];
    if (!clean || clean.toLowerCase() === 'all') {
      localPages = Array.from({ length: seg.contentPages }, (_, i) => i + 1);
    } else {
      localPages = parsePageRange(clean, seg.contentPages).pages;
      if (localPages.length === 0) {
        notify(`Enter valid pages between 1 and ${seg.contentPages}`);
        return;
      }
    }
    const mappedSeg = localPages.map(lp => seg.startPage + lp - 1);
    const mergedSorted = Array.from(new Set([...otherPages, ...mappedSeg])).sort((a, b) => a - b);
    if (mergedSorted.length >= totalP) {
      setPageRangeText('');
      setPageRangeError(null);
      upd({ range: 'all' });
      notify(`Updated range to all ${totalP} pages`);
      return;
    }
    const parts: string[] = [];
    let runStart = mergedSorted[0];
    let prev = mergedSorted[0];
    for (let i = 1; i < mergedSorted.length; i++) {
      if (mergedSorted[i] === prev + 1) {
        prev = mergedSorted[i];
      } else {
        parts.push(runStart === prev ? `${runStart}` : `${runStart}-${prev}`);
        runStart = mergedSorted[i];
        prev = mergedSorted[i];
      }
    }
    parts.push(runStart === prev ? `${runStart}` : `${runStart}-${prev}`);
    const rangeStr = parts.join(', ');
    setPageRangeText(rangeStr);
    setPageRangeError(null);
    upd({ range: rangeStr });
    notify(`Updated range to p.${rangeStr}`);
  };

  const handleCustomRangeInput = (val: string) => {
    setCustomRangeText(val);
    if (!val.trim()) {
      setCustomRangeError(null);
      upd({ colorMode: 'custom', colorPlan: { mode: 'custom', colorPages: [] } });
      return;
    }
    const maxP = file.pages || 1;
    // Don't show error if ending in separator while actively typing (e.g. "1,")
    const isTypingSeparator = /[,\-\s]$/.test(val);
    const parsed = parsePageRange(val, maxP);
    const valid = parsed.pages.filter(p => p >= 1 && p <= maxP);
    if (valid.length === 0 && !isTypingSeparator && val.trim() !== '') {
      setCustomRangeError(`Please enter pages between 1 and ${maxP}`);
    } else {
      setCustomRangeError(null);
      if (valid.length > 0) {
        upd({ colorMode: 'custom', colorPlan: { mode: 'custom', colorPages: valid } });
      }
    }
  };

  const handleCustomRangeBlur = () => {
    const maxP = file.pages || 1;
    if (!customRangeText.trim()) {
      upd({ colorMode: 'custom', colorPlan: { mode: 'custom', colorPages: [] } });
    } else {
      const parsed = parsePageRange(customRangeText, maxP);
      const valid = parsed.pages.filter(p => p >= 1 && p <= maxP);
      upd({ colorMode: 'custom', colorPlan: { mode: 'custom', colorPages: valid } });
      setCustomRangeText(valid.join(', '));
    }
  };

  const applyColorPreset = (pages: number[]) => {
    setCustomRangeText(pages.join(', '));
    setCustomRangeError(null);
    upd({ colorMode: 'custom', colorPlan: { mode: 'custom', colorPages: pages } });
  };

  const sel = (v: boolean) => ({ border: `2px solid ${v ? '#0b1020' : '#e2e8f0'}`, background: v ? '#0b1020' : '#fff', color: v ? '#fff' : '#0b1020' });
  const btn = { cursor: 'pointer' as const, borderRadius: 10, fontWeight: 600 as const, fontSize: 13, minHeight: 44 };
  const presetBtn: React.CSSProperties = {
    padding: '8px 12px',
    borderRadius: 8,
    border: '1px solid #cbd5e1',
    background: '#ffffff',
    color: '#334155',
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
    minHeight: 36
  };

  const fileName = (raw?.name || file.name || '').toLowerCase();
  const isPhotoSheet = Boolean((file as any).isPhotoSheet);
  const isNormalImage = (Boolean(raw?.type?.startsWith('image/')) || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(fileName)) && !isPhotoSheet;
  const isImage = isNormalImage || isPhotoSheet;
  const isPptDoc = /\.(pptx?)$/i.test(fileName) || Boolean((file as any).hasPpt);
  const isSinglePageDoc = (!isPhotoSheet && (file.pages === 1 || isNormalImage));
  const isMultiPageDoc = !isPhotoSheet && !isNormalImage && (file.pages > 1);

  const cfg = useShopConfig(st => st.config);
  const isBwAvail = (cfg.services?.document_bw?.available !== false) && (cfg.services?.bw?.available !== false);
  const isColourAvail = (cfg.services?.document_colour?.available !== false) && (cfg.services?.colour?.available !== false);

  useEffect(() => {
    if (!isColourAvail && (s.colorMode === 'color' || s.colorMode === 'colour' || s.colorMode === 'custom' || s.colorMode === 'auto')) {
      if (isBwAvail) upd({ colorMode: 'bw' });
    } else if (!isBwAvail && s.colorMode === 'bw') {
      if (isColourAvail) upd({ colorMode: 'color' });
    }
  }, [isColourAvail, isBwAvail, s.colorMode]);

  useEffect(() => {
    if (s.paper === 'Glossy') {
      upd({ paper: 'A4' } as any);
    }
  }, [s.paper]);

  const cfgRates = (cfg?.rates as any) || {};
  const bwRate = cfgRates.bw ?? 1.50;
  const duplexRate = cfgRates.duplex ?? (cfgRates.doubleSideDiscount ? Number((bwRate * (1 - cfgRates.doubleSideDiscount)).toFixed(2)) : 0.85);
  const colourRate = cfgRates.colour ?? cfgRates.color ?? 8.00;
  const a3Mult = cfgRates.paperMultipliers?.A3 ?? 2;
  const glossyMult = cfgRates.paperMultipliers?.Glossy ?? 2;
  const mult = s.paper === 'A3' ? a3Mult : (s.paper === 'Legal' || s.paper === 'Glossy') ? glossyMult : 1;

  const isPerPagePhoto = Boolean((file as any).perPagePhotoPricing);
  const layoutKey = (file as any).photoLayout || 'Passport 8-up';
  const basePhotoRate = (typeof (file as any).photoUnitPrice === 'number' && (file as any).photoUnitPrice > 0)
    ? (file as any).photoUnitPrice
    : (layoutKey === 'Passport 8-up' && cfgRates.photoPassport)
      ? cfgRates.photoPassport
      : (layoutKey === '4×6' && cfgRates.photo4x6)
        ? cfgRates.photo4x6
        : (cfgRates.photoRates?.[layoutKey] ?? (layoutKey === 'Passport 8-up' ? 40 : layoutKey === '4×6' ? 30 : 20));
  const photoColorRate = isPerPagePhoto ? colourRate : basePhotoRate;
  const photoBwRate = isPerPagePhoto
    ? ((s.sided ?? 'single') === 'double' ? duplexRate : bwRate)
    : Math.max(5, Math.round(basePhotoRate * 0.5));

  return (
    <div style={{ background: '#fff', borderRadius: 12, border: '1.5px solid #e2e8f0', marginBottom: 8, position: 'relative', overflow: open ? 'visible' : 'hidden' }}>
      {/* ── Compact Header row: Smaller file box, quick status, single Edit toggle ── */}
      <div
        onClick={() => !open && handleToggle()}
        style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 11px', cursor: !open ? 'pointer' : 'default' }}
      >
        <div style={{ display: 'grid', placeItems: 'center', flexShrink: 0 }}>
          <Icon name={isPhotoSheet ? "camera" : "file"} size={18} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 800, fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#0f172a', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {mergedSegments.length > 1
                ? `Merged Document (${mergedSegments.length} files)`
                : file.name}
            </span>
            {Boolean((file as any).isReport) && (
              <span style={{ fontSize: 9.5, fontWeight: 800, background: '#dbeafe', color: '#1d4ed8', padding: '1px 6px', borderRadius: 4, flexShrink: 0 }}>
                REPORT
              </span>
            )}
          </div>
          <div style={{ fontSize: 11, color: '#475569', fontWeight: 600, marginTop: 1, display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
            {isPhotoSheet ? (
              <span>
                Photo ({s.paper === '4x6' ? '4×6' : 'A4'}) · {isPerPagePhoto ? `${file.pages || 1} pg${(file.pages || 1) > 1 ? 's' : ''} · ` : ''}{(file as any).photoLayout || '1'} · {s.colorMode === 'bw' ? 'B&W' : 'Colour'} · ×{s.copies}
              </span>
            ) : isSinglePageDoc ? (
              <span>
                {isNormalImage ? 'Image' : '1p'} · {s.colorMode === 'bw' ? 'B&W' : 'Colour'} · {s.sided === 'double' ? '2-2' : '1-1'} · ×{s.copies}
              </span>
            ) : (
              <span>
                {selectedBillableCount}/{billableTotalPages}p · {
                  s.colorMode === 'bw' ? 'B&W' :
                  (s.colorMode === 'color' || s.colorMode === 'colour') ? 'Colour' :
                  s.colorMode === 'custom' ? `Custom (${(s.colorPlan?.colorPages || []).length} col)` :
                  'B&W'
                } · {s.sided === 'double' ? '2-2' : '1-1'} · ×{s.copies}
              </span>
            )}
            {line && (
              <span style={{ fontWeight: 800, color: '#16a34a' }}>· ₹{line.total.toFixed(2)}</span>
            )}
          </div>

          {line && open && (
            <div style={{ fontSize: 10.5, color: '#64748b', fontWeight: 600, marginTop: 2, lineHeight: 1.25 }}>
              <span>{line.formula}</span>
            </div>
          )}

          {/* Savings chips */}
          <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
            {s.sided === 'double' && s.colorMode !== 'color' && ((file.pages || 1) > 1 || (s.copies || 1) > 1) && (
              <span style={{ fontSize: 10, fontWeight: 700, background: '#dcfce7', color: '#15803d', padding: '2px 7px', borderRadius: 4 }}>
                Saved ₹{((file.pages || 1) * (bwRate - duplexRate) * mult * (s.copies || 1)).toFixed(2)} with 2-2
              </span>
            )}
            {isMultiPageDoc && (s.nUp ?? 1) > 1 && (
              <span style={{ fontSize: 10, fontWeight: 700, background: '#e0f2fe', color: '#0369a1', padding: '2px 7px', borderRadius: 4 }}>
                Saved sheets with {s.nUp}-up
              </span>
            )}
          </div>

          {/* Upload failure or retry row */}
          {uploadError && (
            <div style={{ marginTop: 8, background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '6px 10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: '#dc2626' }}>
              <span>Upload failed: {uploadError}</span>
              <button
                type="button"
                aria-label="Retry upload"
                disabled={retryingUpload}
                onClick={async () => {
                  if (!raw) return;
                  setRetryingUpload(true);
                  try {
                    const res = await api.uploadFile(raw);
                    if (res?.cloudId) {
                      useBasket.getState().updateFile(file.id, { cloudId: res.cloudId, uploadStatus: 'done', uploadError: undefined } as any);
                      notify('Re-uploaded successfully');
                    }
                  } catch (e: any) {
                    useBasket.getState().updateFile(file.id, { uploadError: e?.message || 'Upload retry failed' } as any);
                    notify('Upload retry failed');
                  } finally {
                    setRetryingUpload(false);
                  }
                }}
                style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, padding: '4px 10px', fontSize: 11, fontWeight: 700, cursor: 'pointer', minHeight: 32 }}
              >
                {retryingUpload ? 'Retrying…' : 'Retry ⟳'}
              </button>
            </div>
          )}

          {/* Large file progress indicator */}
          {file.size > 5 * 1024 * 1024 && !(file as any).cloudId && !uploadError && (
            <div style={{ marginTop: 6, fontSize: 11, color: '#64748b', display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ display: 'inline-block', animation: 'spin 1s linear infinite' }}>⏳</span>
              <span>Large file ({(file.size / (1024 * 1024)).toFixed(1)} MB) backing up to cloud…</span>
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button
            onClick={(e) => { e.stopPropagation(); handleToggle(); }}
            aria-label={open ? "Close settings" : "Edit document settings"}
            style={{ ...btn, padding: '8px 14px', background: open ? '#f1f5f9' : '#0b1020', color: open ? '#475569' : '#fff', border: 'none', flexShrink: 0, fontWeight: 700, borderRadius: 10, minHeight: 44 }}
          >
            {open ? 'Done' : 'Edit'}
          </button>
          {!open && (
            <button
              onClick={(e) => { e.stopPropagation(); onRemove(); }}
              aria-label="Remove document"
              title="Remove document"
              style={{
                background: '#f8fafc',
                border: '1.5px solid #e2e8f0',
                borderRadius: 10,
                color: '#ef4444',
                fontSize: 18,
                fontWeight: 700,
                width: 38,
                height: 44,
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center'
              }}
            >
              ×
            </button>
          )}
        </div>
      </div>

      {/* ── Edit panel ── */}
      {open && (
        <div style={{ borderTop: '1.5px solid #e2e8f0', padding: 14, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* ══════════════════════════════════════════════════════════
              CASE 1: PHOTO SHEET SETTINGS
              ══════════════════════════════════════════════════════════ */}
          {isPhotoSheet && (
            <>
              <DocumentPreview file={file} go={go} />
              {/* Copies (First) */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1, marginBottom: 8 }}>COPIES</div>
                <div style={{ display: 'inline-flex', alignItems: 'center', background: '#f1f5f9', borderRadius: 10, border: '1px solid #cbd5e1' }}>
                  <button type="button" onClick={() => upd({ copies: Math.max(1, s.copies - 1) })} style={{ width: 44, height: 44, background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', fontWeight: 800 }}>−</button>
                  <span style={{ minWidth: 40, textAlign: 'center', fontWeight: 800, fontSize: 16 }}>{s.copies}</span>
                  <button type="button" onClick={() => upd({ copies: s.copies + 1 })} style={{ width: 44, height: 44, background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', fontWeight: 800 }}>+</button>
                </div>
              </div>

              {/* Print Color */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1, marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
                  <span>PRINT COLOR</span>
                  <span style={{ color: s.colorMode === 'bw' ? '#16a34a' : '#2563eb', fontWeight: 800 }}>
                    {s.colorMode === 'bw'
                      ? `Black & White (₹${photoBwRate.toFixed(2)}/${isPerPagePhoto ? 'page' : 'sheet'})`
                      : `Full Natural Colour (₹${photoColorRate.toFixed(2)}/${isPerPagePhoto ? 'page' : 'sheet'})`}
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <button
                    type="button"
                    disabled={!isColourAvail}
                    onClick={() => isColourAvail && upd({ colorMode: 'color' })}
                    style={{
                      ...btn,
                      padding: '10px 8px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 3,
                      opacity: isColourAvail ? 1 : 0.45,
                      cursor: isColourAvail ? 'pointer' : 'not-allowed',
                      ...sel(s.colorMode === 'color' || s.colorMode === 'colour')
                    }}
                  >
                    <span style={{ fontSize: 13, fontWeight: 800 }}>🎨 Full Colour</span>
                    <span style={{ fontSize: 10, opacity: 0.8, fontWeight: 500 }}>
                      {!isColourAvail ? 'Unavailable' : `₹${photoColorRate.toFixed(2)}/${isPerPagePhoto ? 'page' : 'sheet'} · Natural photo colours`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={!isBwAvail}
                    onClick={() => isBwAvail && upd({ colorMode: 'bw' })}
                    style={{
                      ...btn,
                      padding: '10px 8px',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 3,
                      opacity: isBwAvail ? 1 : 0.45,
                      cursor: isBwAvail ? 'pointer' : 'not-allowed',
                      ...sel(s.colorMode === 'bw')
                    }}
                  >
                    <span style={{ fontSize: 13, fontWeight: 800 }}>⬛ Black &amp; White</span>
                    <span style={{ fontSize: 10, opacity: 0.8, fontWeight: 500 }}>
                      {!isBwAvail ? 'Unavailable' : (isPerPagePhoto ? `₹${photoBwRate.toFixed(2)}/page · Single-sided B&W` : `₹${photoBwRate.toFixed(2)}/sheet · 50% discount`)}
                    </span>
                  </button>
                </div>
              </div>
            </>
          )}

          {/* ══════════════════════════════════════════════════════════
              CASE 2 & 3: DOCUMENT & REPORT SETTINGS
              Strict sequence: Copies -> 1-1/2-2 -> Colour/B&W -> Files Group -> Page Range -> Live Preview -> Actions
              ══════════════════════════════════════════════════════════ */}
          {(isSinglePageDoc || isMultiPageDoc) && (
            <>
              {/* 1. Number of Copies */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1.2, marginBottom: 8 }}>1 · COPIES</div>
                <div style={{ display: 'inline-flex', alignItems: 'center', background: '#f3f4f6', borderRadius: 10, overflow: 'hidden', border: '1px solid #cbd5e1' }}>
                  <button type="button" onClick={() => upd({ copies: Math.max(1, s.copies - 1) })} style={{ width: 44, height: 44, background: 'none', border: 'none', fontSize: 22, cursor: 'pointer', lineHeight: 1 }}>−</button>
                  <span style={{ minWidth: 36, textAlign: 'center', fontWeight: 700, fontSize: 17 }}>{s.copies}</span>
                  <button type="button" onClick={() => upd({ copies: s.copies + 1 })} style={{ width: 44, height: 44, background: 'none', border: 'none', fontSize: 22, cursor: 'pointer', lineHeight: 1 }}>+</button>
                </div>
              </div>

              {/* 2. Print Sides (1-1 / 2-2) */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1.2, marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>2 · PRINT SIDES (1-1 / 2-2)</span>
                  <span style={{ fontSize: 11, fontWeight: 800, color: s.sided === 'double' ? '#16a34a' : '#0f172a' }}>
                    {s.sided === 'double' ? '2-2 · Back-to-Back (Duplex)' : '1-1 · Single Sided'}
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  {getSidedOptions(bwRate, duplexRate).map(opt => {
                    const isSelected = (s.sided ?? 'single') === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => upd({ sided: opt.value })}
                        style={{
                          ...btn,
                          padding: '10px 8px',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 3,
                          ...sel(isSelected),
                          boxShadow: isSelected ? '0 2px 8px rgba(11,16,32,0.18)' : 'none',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{
                            fontSize: 11,
                            fontWeight: 900,
                            padding: '2px 6px',
                            borderRadius: 4,
                            background: isSelected ? '#3b82f6' : '#e2e8f0',
                            color: isSelected ? '#fff' : '#0f172a',
                            letterSpacing: 0.5
                          }}>
                            {opt.badge}
                          </span>
                          <span style={{ fontSize: 13, fontWeight: 800 }}>{opt.label}</span>
                        </div>
                        <span style={{ fontSize: 10, opacity: isSelected ? 0.9 : 0.75, fontWeight: 500 }}>
                          {opt.sub}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div style={{
                  fontSize: 11,
                  color: s.sided === 'double' ? '#15803d' : '#475569',
                  background: s.sided === 'double' ? '#f0fdf4' : '#f8fafc',
                  border: `1px solid ${s.sided === 'double' ? '#bbf7d0' : '#e2e8f0'}`,
                  borderRadius: 8,
                  padding: '7px 10px',
                  marginTop: 6,
                  lineHeight: 1.4,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6
                }}>
                  <span style={{ fontSize: 13 }}>{s.sided === 'double' ? '🌱' : '📄'}</span>
                  <span>
                    {s.sided === 'double'
                      ? `2-2 Back-to-Back saves paper and costs only ₹${duplexRate.toFixed(2)}/side instead of ₹${bwRate.toFixed(2)}!`
                      : `1-1 Single Sided prints on one side only (₹${bwRate.toFixed(2)} per sheet).`}
                  </span>
                </div>
              </div>

              {/* Orientation (Portrait / Landscape / Auto for PDF, PPT, Docs) */}
              {!isPhotoSheet && (
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1.2, marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
                    <span>ORIENTATION</span>
                    <span style={{ color: '#0f172a', fontWeight: 800 }}>
                      {(s.orientation ?? 'auto') === 'portrait' ? 'Portrait' : (s.orientation ?? 'auto') === 'landscape' ? 'Landscape' : (isPptDoc ? 'Auto (From PPT)' : 'Auto (From File)')}
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                    {([
                      { value: 'auto', label: 'Auto' },
                      { value: 'portrait', label: 'Portrait' },
                      { value: 'landscape', label: 'Landscape' },
                    ] as const).map(opt => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => upd({ orientation: opt.value })}
                        style={{
                          ...btn,
                          padding: '8px 6px',
                          fontSize: 12,
                          ...sel((s.orientation ?? 'auto') === opt.value)
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* 3. Colour / B&W */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1.2, marginBottom: 8 }}>3 · COLOUR MODE (COLOUR / B&amp;W)</div>
                {isMultiPageDoc ? (
                  <div style={{ display: 'flex', gap: 6 }}>
                    {getColorOptions(bwRate, colourRate, isBwAvail, isColourAvail).map(opt => (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={opt.disabled}
                        onClick={() => !opt.disabled && upd({ colorMode: opt.value })}
                        style={{
                          ...btn,
                          flex: 1,
                          padding: '9px 4px',
                          lineHeight: 1.3,
                          opacity: opt.disabled ? 0.45 : 1,
                          cursor: opt.disabled ? 'not-allowed' : 'pointer',
                          ...sel((s.colorMode ?? 'bw') === opt.value || (opt.value === 'color' && s.colorMode === 'colour'))
                        }}
                      >
                        {opt.label}<br /><span style={{ fontSize: 10, fontWeight: 400, opacity: 0.75 }}>{opt.sub}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <button
                      type="button"
                      disabled={!isBwAvail}
                      onClick={() => isBwAvail && upd({ colorMode: 'bw' })}
                      style={{
                        ...btn,
                        padding: '10px 8px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 3,
                        opacity: isBwAvail ? 1 : 0.45,
                        cursor: isBwAvail ? 'pointer' : 'not-allowed',
                        ...sel((s.colorMode ?? 'bw') === 'bw')
                      }}
                    >
                      <span style={{ fontSize: 13, fontWeight: 800 }}>⬛ Black &amp; White</span>
                      <span style={{ fontSize: 10, opacity: 0.8, fontWeight: 500 }}>
                        {!isBwAvail ? 'Unavailable' : `₹${bwRate.toFixed(2)} per page · Default`}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={!isColourAvail}
                      onClick={() => isColourAvail && upd({ colorMode: 'color' })}
                      style={{
                        ...btn,
                        padding: '10px 8px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 3,
                        opacity: isColourAvail ? 1 : 0.45,
                        cursor: isColourAvail ? 'pointer' : 'not-allowed',
                        ...sel(s.colorMode === 'color' || s.colorMode === 'colour')
                      }}
                    >
                      <span style={{ fontSize: 13, fontWeight: 800 }}>🎨 Colour</span>
                      <span style={{ fontSize: 10, opacity: 0.8, fontWeight: 500 }}>
                        {!isColourAvail ? 'Unavailable' : `₹${colourRate.toFixed(2)} per page · Full Colour`}
                      </span>
                    </button>
                  </div>
                )}

                {/* Custom Colour Configuration (when Custom is active) */}
                {isMultiPageDoc && s.colorMode === 'custom' && (
                  <div style={{ background: '#f8fafc', border: '1.5px solid #cbd5e1', borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: 11, fontWeight: 700, color: '#475569' }}>CUSTOM COLOUR PAGES</span>
                      <span style={{ fontSize: 11, fontWeight: 800, color: '#2563eb', background: '#dbeafe', padding: '2px 8px', borderRadius: 6 }}>
                        {(s.colorPlan?.colorPages || []).length} of {billableTotalPages} pages colour
                      </span>
                    </div>

                    <div>
                      <label style={{ fontSize: 11, color: '#64748b', display: 'block', marginBottom: 4 }}>
                        Colour pages (e.g. 1, 5-7):
                      </label>
                      <input
                        type="text"
                        value={customRangeText}
                        placeholder="e.g. 1, 5-7"
                        onChange={e => handleCustomRangeInput(e.target.value)}
                        onBlur={handleCustomRangeBlur}
                        style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: '1.5px solid #cbd5e1', fontSize: 13, boxSizing: 'border-box' }}
                      />
                      {customRangeError && (
                        <div style={{ fontSize: 11, color: '#dc2626', marginTop: 4 }}>
                          {customRangeError}
                        </div>
                      )}
                    </div>

                    <div>
                      <div style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', marginBottom: 6, letterSpacing: 0.5 }}>QUICK PRESETS</div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button type="button" onClick={() => applyColorPreset([1])} style={presetBtn}>
                          First page colour only
                        </button>
                        <button type="button" onClick={() => applyColorPreset([1, file.pages || 1])} style={presetBtn}>
                          First &amp; last page colour
                        </button>
                        <button type="button" onClick={() => applyColorPreset([])} style={presetBtn}>
                          Clear (All B&amp;W)
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* 4. Upload Files Group (Merged segments or single/report document edit & remove) */}
              {(mergedSegments.length > 0 || Boolean((file as any).isReport) || !isPhotoSheet) && (
                <div style={{ background: '#f8fafc', border: '1.5px solid #e2e8f0', borderRadius: 10, padding: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 8 }}>
                    <span style={{ fontSize: 10.5, fontWeight: 800, color: '#475569', letterSpacing: 0.6 }}>
                      {Boolean((file as any).isReport) ? '4 · REPORT FILE GROUP' : '4 · UPLOADED FILES GROUP'}
                    </span>
                    <span style={{ fontSize: 10, color: '#64748b', fontWeight: 600 }}>
                      {mergedSegments.length > 0
                        ? `${mergedSegments.length} file${mergedSegments.length !== 1 ? 's' : ''} · Edit or Remove`
                        : Boolean((file as any).isReport)
                          ? 'Separate per-file Report · Edit or Remove'
                          : 'Edit settings or Remove'}
                    </span>
                  </div>
                  {mergedSegments.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {mergedSegments.map((seg) => {
                        const segColorPages = new Set(s.colorPlan?.colorPages || []);
                        const isAllDocColour = s.colorMode === 'color' || s.colorMode === 'colour';
                        const isSegColour = isAllDocColour || (
                          s.colorMode === 'custom' &&
                          seg.endPage >= seg.startPage &&
                          Array.from({ length: seg.endPage - seg.startPage + 1 }, (_, i) => seg.startPage + i)
                            .every(p => segColorPages.has(p))
                        );
                        const isEditingSeg = editingSegId === seg.id;
                        const isRemovingSeg = removingSegId === seg.id;
                        return (
                          <div
                            key={seg.id}
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 6,
                              padding: '7px 9px',
                              background: '#fff',
                              borderRadius: 8,
                              border: `1px solid ${isSegColour ? '#93c5fd' : '#e2e8f0'}`
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                              <div style={{ minWidth: 0, flex: '1 1 130px' }}>
                                <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {seg.name}
                                </div>
                                <div style={{ fontSize: 10, color: '#64748b' }}>
                                  p.{seg.startPage}–{seg.endPage} ({seg.contentPages} pg{seg.contentPages !== 1 ? 's' : ''})
                                </div>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                                {isColourAvail && isBwAvail && (
                                  <button
                                    type="button"
                                    onClick={() => toggleSegmentColour(seg.startPage, seg.endPage)}
                                    style={{
                                      padding: '4px 8px',
                                      borderRadius: 6,
                                      border: 'none',
                                      fontSize: 10.5,
                                      fontWeight: 800,
                                      cursor: 'pointer',
                                      background: isSegColour ? '#2563eb' : '#0f172a',
                                      color: '#fff',
                                    }}
                                  >
                                    {isSegColour ? '🎨 Colour' : '⬛ B&W'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isEditingSeg) {
                                      setEditingSegId(null);
                                    } else {
                                      setEditingSegId(seg.id);
                                      setSegRangeDraft(`1-${seg.contentPages}`);
                                    }
                                  }}
                                  style={{
                                    padding: '4px 8px',
                                    borderRadius: 6,
                                    border: '1px solid #cbd5e1',
                                    background: isEditingSeg ? '#0f172a' : '#f8fafc',
                                    color: isEditingSeg ? '#fff' : '#0f172a',
                                    fontSize: 10.5,
                                    fontWeight: 700,
                                    cursor: 'pointer',
                                  }}
                                >
                                  {isEditingSeg ? 'Done' : '✎ Edit'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isRemovingSeg}
                                  onClick={() => handleRemoveMergedSegment(seg.id)}
                                  title={`Remove ${seg.name}`}
                                  style={{
                                    padding: '4px 8px',
                                    borderRadius: 6,
                                    border: '1px solid #fecaca',
                                    background: '#fef2f2',
                                    color: '#dc2626',
                                    fontSize: 10.5,
                                    fontWeight: 700,
                                    cursor: isRemovingSeg ? 'wait' : 'pointer',
                                  }}
                                >
                                  {isRemovingSeg ? '…' : 'Remove'}
                                </button>
                              </div>
                            </div>
                            {isEditingSeg && (
                              <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: 7, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
                                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                                  <span style={{ color: '#475569', fontWeight: 700 }}>File Pages (1–{seg.contentPages}):</span>
                                  <input
                                    type="text"
                                    value={segRangeDraft}
                                    onChange={(e) => setSegRangeDraft(e.target.value)}
                                    placeholder={`1-${seg.contentPages}`}
                                    style={{ flex: 1, minWidth: 85, padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 11.5 }}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => handleApplySegmentRange(seg, segRangeDraft)}
                                    style={{ padding: '4px 9px', borderRadius: 6, border: 'none', background: '#16a34a', color: '#fff', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
                                  >
                                    Apply Range
                                  </button>
                                </div>
                                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    onClick={() => upd({ sided: s.sided === 'double' ? 'single' : 'double' })}
                                    style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc', fontSize: 10.5, fontWeight: 700, cursor: 'pointer' }}
                                  >
                                    Sides: {s.sided === 'double' ? '2-2 B2B' : '1-1 Single'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => upd({ orientation: (s.orientation ?? 'auto') === 'portrait' ? 'landscape' : (s.orientation ?? 'auto') === 'landscape' ? 'auto' : 'portrait' })}
                                    style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc', fontSize: 10.5, fontWeight: 700, cursor: 'pointer' }}
                                  >
                                    Orient: {(s.orientation ?? 'auto').toUpperCase()}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => upd({ copies: Math.max(1, (s.copies || 1) - 1) })}
                                    style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', fontWeight: 800, cursor: 'pointer' }}
                                  >
                                    −
                                  </button>
                                  <span style={{ fontWeight: 800 }}>×{s.copies || 1}</span>
                                  <button
                                    type="button"
                                    onClick={() => upd({ copies: Math.min(99, (s.copies || 1) + 1) })}
                                    style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', fontWeight: 800, cursor: 'pointer' }}
                                  >
                                    +
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '7px 9px',
                        background: '#fff',
                        borderRadius: 8,
                        border: `1px solid ${s.colorMode === 'color' || s.colorMode === 'colour' ? '#93c5fd' : '#e2e8f0'}`
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                        <div style={{ minWidth: 0, flex: '1 1 130px' }}>
                          <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {file.name}
                          </div>
                          <div style={{ fontSize: 10, color: '#64748b' }}>
                            {selectedBillableCount}/{billableTotalPages} pg{billableTotalPages !== 1 ? 's' : ''} · {s.sided === 'double' ? '2-2 Back-to-Back' : '1-1 Single'} · {(s.orientation ?? 'auto').toUpperCase()} · ×{s.copies}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                          {isColourAvail && isBwAvail && (
                            <button
                              type="button"
                              onClick={() => upd({ colorMode: s.colorMode === 'color' || s.colorMode === 'colour' ? 'bw' : 'color' })}
                              style={{
                                padding: '4px 8px',
                                borderRadius: 6,
                                border: 'none',
                                fontSize: 10.5,
                                fontWeight: 800,
                                cursor: 'pointer',
                                background: (s.colorMode === 'color' || s.colorMode === 'colour') ? '#2563eb' : '#0f172a',
                                color: '#fff',
                              }}
                            >
                              {(s.colorMode === 'color' || s.colorMode === 'colour') ? '🎨 Colour' : '⬛ B&W'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              if (editingSegId === file.id) {
                                setEditingSegId(null);
                              } else {
                                setEditingSegId(file.id);
                                setPageRangeText((s.range && s.range !== 'all') ? s.range : `1-${file.pages || 1}`);
                              }
                            }}
                            style={{
                              padding: '4px 8px',
                              borderRadius: 6,
                              border: '1px solid #cbd5e1',
                              background: editingSegId === file.id ? '#0f172a' : '#f8fafc',
                              color: editingSegId === file.id ? '#fff' : '#0f172a',
                              fontSize: 10.5,
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            {editingSegId === file.id ? 'Done' : '✎ Edit'}
                          </button>
                          <button
                            type="button"
                            onClick={() => { onRemove(); notify('Document removed'); }}
                            title={`Remove ${file.name}`}
                            style={{
                              padding: '4px 8px',
                              borderRadius: 6,
                              border: '1px solid #fecaca',
                              background: '#fef2f2',
                              color: '#dc2626',
                              fontSize: 10.5,
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                      {editingSegId === file.id && (
                        <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: 7, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ color: '#475569', fontWeight: 700 }}>Range (1–{file.pages || 1}):</span>
                            <input
                              type="text"
                              value={pageRangeText}
                              onChange={(e) => handlePageRangeInput(e.target.value)}
                              onBlur={handlePageRangeBlur}
                              placeholder={`1-${file.pages || 1}`}
                              style={{ flex: 1, minWidth: 85, padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 11.5 }}
                            />
                            <button
                              type="button"
                              onClick={() => { setPageRangeText(''); setPageRangeError(null); upd({ range: 'all' }); }}
                              style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc', fontSize: 10.5, fontWeight: 700, cursor: 'pointer' }}
                            >
                              All Pages
                            </button>
                          </div>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => upd({ sided: s.sided === 'double' ? 'single' : 'double' })}
                              style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc', fontSize: 10.5, fontWeight: 700, cursor: 'pointer' }}
                            >
                              Sides: {s.sided === 'double' ? '2-2 B2B' : '1-1 Single'}
                            </button>
                            <button
                              type="button"
                              onClick={() => upd({ orientation: (s.orientation ?? 'auto') === 'portrait' ? 'landscape' : (s.orientation ?? 'auto') === 'landscape' ? 'auto' : 'portrait' })}
                              style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#f8fafc', fontSize: 10.5, fontWeight: 700, cursor: 'pointer' }}
                            >
                              Orient: {(s.orientation ?? 'auto').toUpperCase()}
                            </button>
                            <button
                              type="button"
                              onClick={() => upd({ copies: Math.max(1, (s.copies || 1) - 1) })}
                              style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', fontWeight: 800, cursor: 'pointer' }}
                            >
                              −
                            </button>
                            <span style={{ fontWeight: 800 }}>×{s.copies || 1}</span>
                            <button
                              type="button"
                              onClick={() => upd({ copies: Math.min(99, (s.copies || 1) + 1) })}
                              style={{ padding: '3px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', fontWeight: 800, cursor: 'pointer' }}
                            >
                              +
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 5. Page Range */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1.2, marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
                  <span>5 · PAGE RANGE</span>
                  <span style={{ color: '#0f172a', fontWeight: 800 }}>
                    {(s.range ?? 'all') === 'all'
                      ? `All ${billableTotalPages} page${billableTotalPages !== 1 ? 's' : ''}`
                      : `${selectedBillableCount} of ${billableTotalPages} pages`}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {(['all', 'custom'] as const).map(r => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => {
                        if (r === 'all') {
                          setPageRangeText('');
                          setPageRangeError(null);
                          upd({ range: 'all' });
                        } else {
                          const defaultCustom = (s.range && s.range !== 'all') ? s.range : `1-${file.pages || 1}`;
                          setPageRangeText(defaultCustom);
                          setPageRangeError(null);
                          upd({ range: defaultCustom });
                        }
                      }}
                      style={{ ...btn, flex: 1, padding: 10, ...sel(r === 'all' ? (s.range ?? 'all') === 'all' : s.range !== 'all') }}
                    >
                      {r === 'all' ? `All pages (${billableTotalPages})` : 'Custom range'}
                    </button>
                  ))}
                </div>
                {s.range !== 'all' && (
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <input
                      type="text"
                      value={pageRangeText}
                      placeholder={`e.g. 1-${Math.min(file.pages || 1, 5)}, ${file.pages || 1}`}
                      onChange={e => handlePageRangeInput(e.target.value)}
                      onBlur={handlePageRangeBlur}
                      style={{ width: '100%', padding: '8px 10px', borderRadius: 8, border: `1.5px solid ${pageRangeError ? '#ef4444' : '#cbd5e1'}`, fontSize: 13, boxSizing: 'border-box' }}
                    />
                    {pageRangeError && (
                      <div style={{ fontSize: 11, color: '#dc2626', fontWeight: 600 }}>{pageRangeError}</div>
                    )}
                    {mergedSegments.length > 1 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {mergedSegments.map(seg => (
                          <button
                            key={seg.id}
                            type="button"
                            onClick={() => {
                              const segRange = seg.startPage === seg.endPage ? `${seg.startPage}` : `${seg.startPage}-${seg.endPage}`;
                              setPageRangeText(segRange);
                              setPageRangeError(null);
                              upd({ range: segRange });
                            }}
                            style={{ ...presetBtn, padding: '5px 8px', fontSize: 10 }}
                          >
                            {seg.name.slice(0, 14)} (p.{seg.startPage}–{seg.endPage})
                          </button>
                        ))}
                      </div>
                    )}
                    <span style={{ fontSize: 10, color: '#64748b', display: 'block' }}>
                      Enter page numbers or ranges separated by commas (e.g. 1-3, 5, 8) · Selected: <b>{selectedBillableCount}</b> page{selectedBillableCount !== 1 ? 's' : ''}
                    </span>
                  </div>
                )}
              </div>

              {/* 6. Live Document Preview (placed AFTER settings & page range) */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', letterSpacing: 1.2, marginBottom: 8 }}>6 · DOCUMENT PREVIEW</div>
                <DocumentPreview file={file} go={go} />
              </div>
            </>
          )}

          {/* 7. Bottom Action Row: + Add more files, Delete, Done · Collapse */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              {onAddMore && (
                <button
                  type="button"
                  onClick={onAddMore}
                  style={{
                    flex: 1,
                    padding: '12px 10px',
                    background: Boolean((file as any).isReport) ? '#eff6ff' : '#f1f5f9',
                    color: Boolean((file as any).isReport) ? '#1d4ed8' : '#0f172a',
                    border: `1.5px solid ${Boolean((file as any).isReport) ? '#2563eb' : '#cbd5e1'}`,
                    borderRadius: 12,
                    fontWeight: 800,
                    fontSize: 13,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6
                  }}
                >
                  + Add {Boolean((file as any).isReport) ? 'Report' : 'More Files'}
                </button>
              )}
              <button
                type="button"
                onClick={onRemove}
                style={{
                  flex: 1,
                  padding: '12px 10px',
                  background: '#fee2e2',
                  color: '#dc2626',
                  border: '1.5px solid #fecaca',
                  borderRadius: 12,
                  fontWeight: 800,
                  fontSize: 13,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6
                }}
              >
                Delete
              </button>
            </div>
            <button
              type="button"
              onClick={handleToggle}
              style={{
                width: '100%',
                padding: '13px 16px',
                background: '#0f172a',
                color: '#ffffff',
                border: 'none',
                borderRadius: 12,
                fontWeight: 800,
                fontSize: 14,
                cursor: 'pointer',
                boxShadow: '0 4px 12px rgba(15, 23, 42, 0.2)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6
              }}
            >
              Done · Collapse
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Basket screen ─────────────────────────────── */
function Basket({ go, setSheet }: { go: (screen: Screen) => void; setSheet: (sheet: Sheet) => void }) {
  const basket = useBasket();
  const pricing = usePricing();
  const cfg = useShopConfig(st => st.config);
  const { files, services, activeFileId, removeFile, removeService, addFile, updateFile } = basket;

  const handleAddMore = () => {
    browseAndAddFiles(go, addFile);
  };

  const handleAddMoreReports = () => {
    browseAndAddFiles(go, addFile, { isReport: true });
  };



  const lastFileRef = useRef<HTMLDivElement | null>(null);
  const prevCount = useRef(files.length);

  useEffect(() => {
    if (files.length > prevCount.current) {
      setTimeout(() => {
        lastFileRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 150);
    }
    prevCount.current = files.length;
  }, [files.length]);

  // Track which file is expanded (auto-opened for merged/new file on arrival, manually collapsible)
  // MUST be declared before any conditional return to preserve React Hook call order
  const [expandedFileId, setExpandedFileId] = useState<string | null>(() => {
    return activeFileId || files[files.length - 1]?.id || null;
  });
  const lastAutoOpenedIdRef = useRef<string | null>(activeFileId);

  // Keep expandedFileId open & valid after verification/merge or file updates without blocking manual collapse
  useEffect(() => {
    if (files.length === 0) {
      setExpandedFileId(null);
      lastAutoOpenedIdRef.current = null;
      return;
    }
    if (activeFileId && activeFileId !== lastAutoOpenedIdRef.current && files.some(f => f.id === activeFileId)) {
      lastAutoOpenedIdRef.current = activeFileId;
      setExpandedFileId(activeFileId);
    } else if (expandedFileId && !files.some(f => f.id === expandedFileId)) {
      setExpandedFileId(activeFileId || files[files.length - 1].id);
    }
  }, [files, activeFileId, expandedFileId]);

  /* ── 2. Empty Basket Screen ── */
  if (files.length === 0 && services.length === 0) {
    return (
      <main className="page" style={{ display: 'flex', flexDirection: 'column', background: '#f7f4ee', minHeight: '100dvh' }}>
        <Topbar title="Basket" back onBack={() => go('entry')} />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32, textAlign: 'center' }}>
          <div style={{ display: 'grid', placeItems: 'center', marginBottom: 16 }}><Icon name="basket" size={52} /></div>
          <h2 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 700 }}>Basket is empty</h2>
          <p style={{ margin: '0 0 24px', color: '#718096', fontSize: 15 }}>Upload files or add from Other Services</p>
          <button className="primary" style={{ padding: '14px 32px', fontSize: 15 }} onClick={() => go('entry')}>Browse files</button>
        </div>
      </main>
    );
  }

  const totalPages = files.reduce((sum, f) => {
    const sepSet = new Set<number>(((f as any).separatorPages as number[] | undefined) || []);
    const selected = parsePageRange(f.settings?.range || 'all', f.pages || 1).pages;
    const count = selected.filter(p => !sepSet.has(p)).length;
    return sum + Math.max(0, count) * (f.settings?.copies ?? 1);
  }, 0);

  return (
    <main className="page has-dock" style={{ display: 'flex', flexDirection: 'column', background: '#f7f4ee', minHeight: '100dvh' }}>
      <Topbar title={`Basket · ${files.length} item${files.length !== 1 ? 's' : ''}`} back onBack={() => go('entry')} />

      <div style={{ flex: 1, padding: '12px 0 44px' }}>
        {/* Files */}
        {files.length > 0 && (
          <div>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.5, color: '#718096', margin: '4px 2px 8px' }}>FILES</div>
            {files.filter(f => Boolean((f as any).isReport)).length >= 2 && (
              <div style={{
                marginBottom: 10,
                padding: '9px 12px',
                borderRadius: 10,
                background: '#eff6ff',
                border: '1px solid #bfdbfe',
                color: '#1e40af',
                fontSize: 11.5,
                fontWeight: 700,
                lineHeight: 1.4
              }}>
                Separate per-file Report settings · B&amp;W &amp; Colour reports are grouped and routed automatically on Counter.
              </div>
            )}
            {files.map((f, idx) => {
              const isThisCardOpen = files.length === 1 ? (expandedFileId !== null) : (expandedFileId === f.id);
              return (
                <div key={f.id} ref={idx === files.length - 1 ? lastFileRef : undefined}>
                  <FileCard
                    file={f}
                    onUpdate={updated => updateFile(updated.id, updated)}
                    onRemove={() => {
                      removeFile(f.id);
                      notify('File removed from basket');
                    }}
                    onAddMore={() => Boolean((f as any).isReport) ? handleAddMoreReports() : handleAddMore()}
                    go={go}
                    isOpen={isThisCardOpen}
                    onToggleOpen={() => {
                      if (isThisCardOpen) {
                        setExpandedFileId(null);
                      } else {
                        setExpandedFileId(f.id);
                        useBasket.getState().setActiveFileId(f.id);
                      }
                    }}
                  />
                </div>
              );
            })}
            <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
              <button
                onClick={handleAddMore}
                style={{
                  flex: 1,
                  padding: '13px 12px',
                  borderRadius: 14,
                  border: '1.5px solid #0f172a',
                  background: '#0f172a',
                  color: '#ffffff',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                  boxShadow: '0 4px 12px rgba(15, 23, 42, 0.18)'
                }}
              >
                <span style={{ fontSize: 16, lineHeight: 1 }}>+</span> Add Documents
              </button>
              <button
                onClick={handleAddMoreReports}
                style={{
                  flex: 1,
                  padding: '13px 12px',
                  borderRadius: 14,
                  border: '1.5px solid #2563eb',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6
                }}
              >
                <span style={{ fontSize: 16, lineHeight: 1 }}>+</span> Add Report
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Fixed bottom checkout bar (auto-unfixes when software keyboard opens) */}
      <div
        className="basket-checkout-dock"
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          background: '#ffffff',
          borderTop: '1.5px solid #cbd5e1',
          padding: '14px 20px calc(24px + env(safe-area-inset-bottom, 0px))',
          boxShadow: '0 -4px 20px rgba(0, 0, 0, 0.08)',
          zIndex: 50
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, maxWidth: 600, margin: '0 auto 10px' }}>
          <div>
            <div style={{ fontSize: 13, color: '#334155', fontWeight: 700 }}>{totalPages} page{totalPages !== 1 ? 's' : ''} to print</div>
            {pricing.savingsTip && <div style={{ fontSize: 11, color: '#16a34a', fontWeight: 700, marginTop: 2 }}>{pricing.savingsTip}</div>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button style={{ fontSize: 13, color: '#2563eb', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline', padding: 0, fontWeight: 700 }} onClick={() => setSheet('breakdown')}>
              Breakdown
            </button>
            <div style={{ fontSize: 30, fontWeight: 900, color: '#0f172a', letterSpacing: -1 }}>₹{pricing.total.toFixed(2)}</div>
          </div>
        </div>
        <button
          className="primary full"
          style={{
            width: '100%',
            maxWidth: 600,
            margin: '0 auto',
            display: 'block',
            padding: 16,
            fontSize: 17,
            fontWeight: 800,
            borderRadius: 14,
            letterSpacing: 0.2,
            cursor: 'pointer'
          }}
          onClick={() => go('checkout')}
        >
          Proceed to Checkout →
        </button>
      </div>
    </main>
  );
}
export default Basket;
