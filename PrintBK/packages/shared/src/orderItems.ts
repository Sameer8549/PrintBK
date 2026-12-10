import type { Basket, ShopConfig, PrintFile, ServiceLine } from './schemas';
import {
  OrderItem,
  OrderItemSchema,
  DocumentBwSpecs,
  DocumentColourSpecs,
  PhotoSpecs,
  BindingSpecs,
  LaminationSpecs,
  ScanningSpecs,
  PhotocopySpecs,
  TypingCustomSpecs
} from './schemas';
import { defaultShopConfig } from './defaultConfig';
import { computeFilePrintDetails, DEFAULT_PHOTO_LAYOUT_RATES } from './pricing';
import { parsePageRange } from './parsePageRange';

/**
 * Maps a student's basket (files and services) into strongly-typed, validated
 * OrderItem records for the staff counter tables and print agent.
 */
export function basketToOrderItems(basket: Basket, cfg?: ShopConfig): OrderItem[] {
  const config = cfg || defaultShopConfig;
  const items: OrderItem[] = [];
  const reportEntries: any[] = [];
  const processedPhotoFileIds = new Set<string>();

  // 1. Process files
  for (const file of basket.files || []) {
    const s = file.settings || ({} as any);
    const copies = s.copies ?? 1;
    const sided = s.sided ?? 'single';
    const paper = s.paper ?? 'A4';
    const orientation = s.orientation ?? 'auto';
    const nUp = s.nUp ?? 1;
    const layout = s.layout ?? (s.booklet ? 'booklet' : 'standard');
    const duplexEdge = sided === 'double'
      ? (s.duplexEdge ?? (orientation === 'landscape' ? 'short' : 'long'))
      : undefined;

    const isPhoto = Boolean(
      (file as any).isPhotoSheet ||
      (file as any).photoLayout ||
      (s as any).photoSize
    );

    if (isPhoto) {
      // Photo Item strictly for Photos counter queue
      const layoutKey = (file as any).photoLayout || (s as any).photoLayout || ((s as any).photoSize === '8x8' ? '8×8 Square' : (s as any).photoSize === '4x6' ? '4×6' : 'Full Sheet Photo');
      const colorMode = s.colorPlan?.mode ?? s.colorMode ?? 'colour';
      const isPerPagePhoto = Boolean((file as any).perPagePhotoPricing);

      if (isPerPagePhoto) {
        const pagesCount = Math.max(1, Number(file.pages || 1));
        const bwRate = config.rates.bw ?? 1.50;
        const duplexRate = (config.rates as any).duplex ?? ((config.rates as any).doubleSideDiscount ? Number((bwRate * (1 - (config.rates as any).doubleSideDiscount)).toFixed(2)) : 0.85);
        const colourRate = (config.rates as any).colour ?? config.rates.color ?? 8.00;
        const unitPageRate = colorMode === 'bw'
          ? (sided === 'double' ? duplexRate : bwRate)
          : colourRate;
        const totalPhotoPrice = Math.round(pagesCount * copies * unitPageRate * 100) / 100;
        const totalSheets = pagesCount * copies;
        const perPagePaper = (s.paper === '4x6' || layoutKey.includes('4×6') || layoutKey.includes('4x6') || layoutKey.toLowerCase().includes('passport')) ? '4x6' : 'A4';

        const specs = {
          size: perPagePaper,
          paper: perPagePaper,
          paperType: 'glossy',
          copies,
          sides: sided,
          sided,
          fileId: file.id,
          cloudId: (file as any).cloudId,
          fileName: file.name,
          originalFilename: file.name,
          photoLayout: layoutKey,
          preset: layoutKey,
          pagesTotal: pagesCount,
          pagesCount,
          totalSheets,
          bwPagesCount: colorMode === 'bw' ? totalSheets : 0,
          colourPagesCount: colorMode === 'bw' ? 0 : totalSheets,
          photoCount: pagesCount,
          sheetLayout: `Photo Print · ${layoutKey}`,
          colourMode: colorMode === 'bw' ? 'Monochrome B&W' : 'Full Color',
          colorMode: colorMode === 'bw' ? 'bw' : 'colour',
          printInstructions: `Photo Print · ${layoutKey} · ${pagesCount} ${perPagePaper} pg${pagesCount > 1 ? 's' : ''} · ${colorMode === 'bw' ? 'B&W' : 'Full Color'} · ${copies} ${copies > 1 ? 'copies' : 'copy'}`
        };

        const item: OrderItem = {
          id: `photo-${file.id}`,
          type: 'photo',
          title: file.name,
          quantity: copies,
          specifications: specs,
          computedPricing: {
            baseRate: unitPageRate,
            unitPrice: unitPageRate,
            lineTotal: totalPhotoPrice,
            colourSubtotal: colorMode === 'bw' ? 0 : totalPhotoPrice,
            bwSubtotal: colorMode === 'bw' ? totalPhotoPrice : 0
          },
          printInstructions: specs.printInstructions
        };
        items.push(OrderItemSchema.parse(item));
        processedPhotoFileIds.add(file.id);
        continue;
      }

      const layoutLower = String(layoutKey || '').toLowerCase();
      const size = (layoutLower.includes('passport') || String((s as any).photoSize || '').toLowerCase() === 'passport')
        ? 'passport'
        : (layoutLower.includes('4x6') || layoutLower.includes('4×6') || (s as any).photoSize === '4x6' || s.paper === '4x6')
          ? '4x6'
          : 'A4';

      const photoRate = (typeof (file as any).photoUnitPrice === 'number' && (file as any).photoUnitPrice > 0)
        ? (file as any).photoUnitPrice
        : (layoutKey === 'Passport 8-up' && (config.rates as any).photoPassport)
          ? (config.rates as any).photoPassport
          : (layoutKey === '4×6' && (config.rates as any).photo4x6)
            ? (config.rates as any).photo4x6
            : ((config.rates as any).photoRates?.[layoutKey] ?? DEFAULT_PHOTO_LAYOUT_RATES[layoutKey] ?? 20);

      const photoPrice = (colorMode === 'bw') ? Math.max(5, Math.round(photoRate * 0.5)) : photoRate;
      const paperMult = (s.paper === '4x6' || s.paper === 'A4')
        ? 1
        : ((config.rates.paperMultipliers as any)?.[s.paper] ?? ((s.paper === 'A3' || s.paper === 'Glossy' || s.paper === 'Legal') ? 2 : 1));
      const totalPhotoPrice = photoPrice * paperMult * copies;

      const resolvedNonPerPagePaper = (size === '4x6' || size === 'passport' || s.paper === '4x6') ? '4x6' : 'A4';
      const isPassportNonPerPage = size === 'passport';
      const specs = {
        size,
        paper: resolvedNonPerPagePaper,
        paperType: 'glossy',
        copies,
        fileId: file.id,
        cloudId: (file as any).cloudId,
        fileName: file.name,
        originalFilename: file.name,
        photoLayout: layoutKey,
        preset: layoutKey,
        photoCount: isPassportNonPerPage ? 8 : 1,
        sheetLayout: isPassportNonPerPage ? 'Passport Photo · 10×15 cm (4×6")' : `Photo Print · ${layoutKey}`,
        colourMode: colorMode === 'bw' ? 'Monochrome B&W' : 'Natural Colour',
        colorMode: colorMode === 'bw' ? 'bw' : 'colour',
        printInstructions: isPassportNonPerPage
          ? `Passport Photo (10×15 cm · 4×6") · 8 photos · ${colorMode === 'bw' ? 'B&W' : 'Colour'} · ${copies} ${copies > 1 ? 'sheets' : 'sheet'}`
          : `Photo Print · ${layoutKey} · ${colorMode === 'bw' ? 'B&W' : 'Colour'} · ${copies} ${copies > 1 ? 'copies' : 'copy'}`
      };

      const item: OrderItem = {
        id: `photo-${file.id}`,
        type: 'photo',
        title: isPassportNonPerPage ? `Passport Photo (4×6) — ${file.name}` : file.name,
        quantity: copies,
        specifications: specs,
        computedPricing: {
          baseRate: photoPrice,
          unitPrice: photoPrice,
          lineTotal: totalPhotoPrice,
          colourSubtotal: colorMode === 'bw' ? 0 : totalPhotoPrice,
          bwSubtotal: colorMode === 'bw' ? totalPhotoPrice : 0
        },
        printInstructions: specs.printInstructions
      };

      items.push(OrderItemSchema.parse(item));
      processedPhotoFileIds.add(file.id);
      continue;
    }

    const details = computeFilePrintDetails(file);
    const { pages: rawRangePages } = parsePageRange(s.range ?? 'all', file.pages || 1);
    const separatorSet = new Set<number>(((file as any).separatorPages as number[] | undefined) || []);
    const pages = separatorSet.size > 0
      ? rawRangePages.filter(p => !separatorSet.has(p))
      : rawRangePages;

    // Compute pricing matching calculateOrderPrice
    let physicalPages = pages.length;
    physicalPages = Math.ceil(physicalPages / nUp);
    if (s.booklet) {
      physicalPages = Math.ceil(pages.length / 4) * 2;
    }

    // Total printed sheets strictly from non-separator content pages
    const printedPageCount = pages.length;
    let printedPhysicalPages = Math.ceil(printedPageCount / nUp);
    if (s.booklet) {
      printedPhysicalPages = Math.ceil(printedPageCount / 4) * 2;
    }
    let sheets = printedPhysicalPages;
    if (sided === 'double') {
      sheets = Math.ceil(printedPhysicalPages / 2);
    }
    const totalSheets = sheets * copies;

    let colorPages = 0;
    let bwPages = 0;
    const colorMode = s.colorPlan?.mode ?? s.colorMode ?? 'bw';

    if (colorMode === 'color' || colorMode === 'colour') {
      colorPages = physicalPages;
      bwPages = 0;
    } else if (colorMode === 'bw') {
      colorPages = 0;
      bwPages = physicalPages;
    } else if (colorMode === 'custom') {
      const colorSet = new Set<number>(s.colorPlan?.colorPages || (s as any).colorPages || []);
      if (s.booklet) {
        for (let i = 0; i < pages.length; i += 2) {
          const slot = pages.slice(i, i + 2);
          if (slot.some((p: number) => colorSet.has(p))) colorPages++;
          else bwPages++;
        }
      } else {
        for (let i = 0; i < pages.length; i += nUp) {
          const slot = pages.slice(i, i + nUp);
          if (slot.some((p: number) => colorSet.has(p))) colorPages++;
          else bwPages++;
        }
      }
    } else {
      const ratio = pages.length > 0 ? ((file.colorPages || 0) / (file.pages || 1)) : 0;
      colorPages = Math.ceil(physicalPages * ratio);
      bwPages = physicalPages - colorPages;
    }

    const paperMult = (config.rates.paperMultipliers as any)?.[paper] ?? 1;
    const bwRate = config.rates.bw ?? 1.50;
    const duplexRate = (config.rates as any).duplex ?? ((config.rates as any).doubleSideDiscount ? Number((bwRate * (1 - (config.rates as any).doubleSideDiscount)).toFixed(2)) : 0.85);
    const colourRate = (config.rates as any).colour ?? config.rates.color ?? 8.00;
    const bulkThreshold = (config.rates as any).bulkTierThreshold ?? (config.rates as any).bulk ?? 100;
    const bulkRate = (config.rates as any).bulkTierRate ?? (config.rates as any).bulkRate ?? 0.80;

    let pricePerPageBW = (sided === 'double' ? duplexRate : bwRate) * paperMult;
    const pricePerPageColor = colourRate * paperMult;

    if (totalSheets >= bulkThreshold) {
      pricePerPageBW = Math.min(pricePerPageBW, bulkRate * paperMult);
    }

    const bwSubtotal = bwPages * pricePerPageBW * copies;
    const colourSubtotal = colorPages * pricePerPageColor * copies;
    const fileTotal = Math.round((bwSubtotal + colourSubtotal) * 100) / 100;
    const unitPrice = Math.round((fileTotal / copies) * 100) / 100;

    // Check if report upload item (each report file preserves its own settings without merging,
    // and agent sends report B&W & Colour streams separately inside the same order)
    if (Boolean((file as any).isReport)) {
      reportEntries.push({
        id: file.id,
        fileId: file.id,
        cloudId: (file as any).cloudId,
        name: file.name,
        originalFilename: file.name,
        pages: pages.length,
        fullFilePages: file.pages || 1,
        contentPages: pages.length,
        selectedPagesCount: pages.length,
        pagesTotal: pages.length,
        copies,
        sides: sided,
        sided,
        paper,
        orientation,
        nUp,
        duplexEdge,
        layout,
        colorMode,
        range: s.range ?? 'all',
        pageRotations: s.pageRotations || {},
        colorPlan: details.colorPlan,
        bwPagesCount: details.bwPrintedPages.length,
        colourPagesCount: details.colorPrintedPages.length,
        totalSheets,
        bwSubtotal: Math.round(bwSubtotal * 100) / 100,
        colourSubtotal: Math.round(colourSubtotal * 100) / 100,
        lineTotal: fileTotal,
        settings: {
          ...s,
          copies,
          colorMode,
          colorPlan: details.colorPlan,
          sided,
          sides: sided,
          paper,
          orientation,
          nUp,
          range: s.range ?? 'all',
          fullFilePages: file.pages || 1,
          selectedPagesCount: pages.length,
          pageRotations: s.pageRotations || {},
          totalSheets,
        },
      });
      continue;
    }

    // Check if colour item or pure B&W
    const hasColour = colorPages > 0 || details.colorPrintedPages.length > 0;

    if (hasColour) {
      const specs: DocumentColourSpecs = {
        pages: pages.length,
        fullFilePages: file.pages || 1,
        contentPages: pages.length,
        selectedPagesCount: pages.length,
        pagesTotal: pages.length,
        copies,
        sides: sided,
        sided,
        paper,
        orientation,
        nUp,
        duplexEdge,
        fileId: file.id,
        cloudId: (file as any).cloudId,
        originalFilename: file.name,
        layout,
        colorMode: colorMode as any,
        range: s.range ?? 'all',
        pageRotations: s.pageRotations || {},
        totalSheets,
        colorPlan: details.colorPlan,
        bwPagesCount: details.bwPrintedPages.length,
        colourPagesCount: details.colorPrintedPages.length,
        isMergedDocument: Boolean((file as any).isMergedDocument),
        hasPpt: Boolean((file as any).hasPpt),
        separatorPages: (file as any).separatorPages,
        mergedSegments: (file as any).mergedSegments,
      };

      const colorDesc = specs.bwPagesCount > 0
        ? `Colour (${specs.colourPagesCount} colour, ${specs.bwPagesCount} B&W)`
        : `Colour (${specs.colourPagesCount} pages)`;
      const sidesDesc = sided === 'double' ? `2-sided, ${duplexEdge}-edge` : '1-sided';
      const combineNote = (specs.bwPagesCount > 0 && specs.colourPagesCount > 0)
        ? ` · COMBINE: Col p${details.colorPrintedPages.join(',')} + BW p${details.bwPrintedPages.join(',')}`
        : '';
      const printInstructions = `${paper}, ${colorDesc}, ${sidesDesc}, ${nUp}-up, ${copies} ${copies > 1 ? 'copies' : 'copy'}${combineNote}`;

      const item: OrderItem = {
        id: `doc-${file.id}`,
        type: 'document_colour',
        title: file.name,
        quantity: copies,
        specifications: specs,
        computedPricing: {
          baseRate: pricePerPageColor,
          unitPrice,
          lineTotal: fileTotal,
          bwSubtotal: Math.round(bwSubtotal * 100) / 100,
          colourSubtotal: Math.round(colourSubtotal * 100) / 100
        },
        printInstructions
      };

      items.push(OrderItemSchema.parse(item));
    } else {
      const specs: DocumentBwSpecs = {
        pages: pages.length,
        fullFilePages: file.pages || 1,
        contentPages: pages.length,
        selectedPagesCount: pages.length,
        pagesTotal: pages.length,
        copies,
        sides: sided,
        sided,
        paper,
        orientation,
        nUp,
        duplexEdge,
        fileId: file.id,
        cloudId: (file as any).cloudId,
        originalFilename: file.name,
        layout,
        colorMode: 'bw',
        range: s.range ?? 'all',
        pageRotations: s.pageRotations || {},
        totalSheets,
        isMergedDocument: Boolean((file as any).isMergedDocument),
        hasPpt: Boolean((file as any).hasPpt),
        separatorPages: (file as any).separatorPages,
        mergedSegments: (file as any).mergedSegments,
      };

      const sidesDesc = sided === 'double' ? `2-sided, ${duplexEdge}-edge` : '1-sided';
      const printInstructions = `${paper}, B&W, ${sidesDesc}, ${nUp}-up, ${copies} ${copies > 1 ? 'copies' : 'copy'}`;

      const item: OrderItem = {
        id: `doc-${file.id}`,
        type: 'document_bw',
        title: file.name,
        quantity: copies,
        specifications: specs,
        computedPricing: {
          baseRate: pricePerPageBW,
          unitPrice,
          lineTotal: fileTotal,
          bwSubtotal: fileTotal,
          colourSubtotal: 0
        },
        printInstructions
      };

      items.push(OrderItemSchema.parse(item));
    }
  }

  // 1b. Merge multiple B&W documents in the same order into one combined B&W batch item
  // Preserves each file's exact pages/copies/sides so agent separates each file onto fresh sheets without bleeding
  const bwDocIndices: number[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    if (items[idx].type === 'document_bw') {
      bwDocIndices.push(idx);
    }
  }
  if (bwDocIndices.length > 1) {
    const bwItems = bwDocIndices.map(i => items[i]);
    const mergedFiles = bwItems.map((it) => {
      const sp: any = it.specifications || {};
      const selPages = Number(sp.selectedPagesCount || sp.contentPages || sp.pagesTotal || sp.pages || 1);
      const fullPages = Number(sp.fullFilePages || sp.pages || selPages || 1);
      const fCopies = Number(sp.copies || it.quantity || 1);
      const fSides = sp.sides || sp.sided || 'single';
      const fSheets = Number(sp.totalSheets || Math.ceil(selPages / (fSides === 'double' ? 2 : 1)) * fCopies);
      return {
        id: sp.fileId || it.id,
        fileId: sp.fileId || it.id,
        cloudId: sp.cloudId,
        name: sp.originalFilename || it.title,
        pages: selPages,
        fullFilePages: fullPages,
        pageCount: selPages,
        contentPages: selPages,
        selectedPagesCount: selPages,
        pagesTotal: selPages,
        copies: fCopies,
        sides: fSides,
        sided: fSides,
        paper: sp.paper || 'A4',
        orientation: sp.orientation || 'auto',
        nUp: sp.nUp || 1,
        duplexEdge: sp.duplexEdge,
        layout: sp.layout || 'standard',
        range: sp.range || 'all',
        pageRotations: sp.pageRotations || {},
        isMergedDocument: sp.isMergedDocument,
        hasPpt: sp.hasPpt,
        separatorPages: sp.separatorPages,
        mergedSegments: sp.mergedSegments,
        totalSheets: fSheets,
        settings: {
          copies: fCopies,
          colorMode: 'bw',
          sided: fSides,
          sides: fSides,
          paper: sp.paper || 'A4',
          orientation: sp.orientation || 'auto',
          nUp: sp.nUp || 1,
          duplexEdge: sp.duplexEdge,
          layout: sp.layout || 'standard',
          range: sp.range || 'all',
          fullFilePages: fullPages,
          selectedPagesCount: selPages,
          pageRotations: sp.pageRotations || {},
          isMergedDocument: sp.isMergedDocument,
          hasPpt: sp.hasPpt,
          separatorPages: sp.separatorPages,
          mergedSegments: sp.mergedSegments,
          totalSheets: fSheets
        }
      };
    });

    const totalPagesSum = mergedFiles.reduce((s, f) => s + f.selectedPagesCount, 0);
    const fullPagesSum = mergedFiles.reduce((s, f) => s + f.fullFilePages, 0);
    const totalSheetsSum = mergedFiles.reduce((s, f) => s + f.totalSheets, 0);
    const totalBwAmount = Math.round(bwItems.reduce((s, it) => s + Number(it.computedPricing?.lineTotal || 0), 0) * 100) / 100;
    const allSidesDouble = mergedFiles.every(f => f.sides === 'double');
    const allSidesSingle = mergedFiles.every(f => f.sides === 'single');
    const firstFile = mergedFiles[0];
    const batchFileRefs = mergedFiles.map(f => f.cloudId || f.fileId).filter(Boolean) as string[];

    const mergedSpecs: DocumentBwSpecs = {
      pages: totalPagesSum,
      fullFilePages: fullPagesSum,
      contentPages: totalPagesSum,
      selectedPagesCount: totalPagesSum,
      pagesTotal: totalPagesSum,
      bwPagesCount: totalPagesSum,
      colourPagesCount: 0,
      copies: 1,
      sides: allSidesDouble ? 'double' : 'single',
      sided: allSidesDouble ? 'double' : 'single',
      paper: 'A4',
      orientation: 'auto',
      nUp: 1,
      fileId: firstFile.fileId,
      cloudId: firstFile.cloudId,
      originalFilename: `${mergedFiles.length} B&W files merged (${firstFile.name} + ${mergedFiles.length - 1} more)`,
      layout: 'standard',
      colorMode: 'bw',
      mergedBatch: true,
      fileCount: mergedFiles.length,
      totalSheets: totalSheetsSum,
      files: mergedFiles,
      fileRefs: batchFileRefs
    };

    const sidesSummary = allSidesSingle ? '1-1 Single-sided' : (allSidesDouble ? '2-2 Double-sided' : 'Mixed 1-1 / 2-2');
    const mergedItem: OrderItem = {
      id: `doc-bw-batch-${firstFile.fileId}`,
      type: 'document_bw',
      title: `${mergedFiles.length} B&W files (${firstFile.name})`,
      quantity: 1,
      specifications: mergedSpecs,
      computedPricing: {
        baseRate: bwItems[0].computedPricing?.baseRate,
        unitPrice: totalBwAmount,
        lineTotal: totalBwAmount,
        bwSubtotal: totalBwAmount,
        colourSubtotal: 0
      },
      printInstructions: `Merged B&W batch (${mergedFiles.length} files, ${totalPagesSum} pages, ${totalSheetsSum} sheets, ${sidesSummary}, separate sheet boundary per file)`
    };

    const parsedMerged = OrderItemSchema.parse(mergedItem);
    const firstBwIdx = bwDocIndices[0];
    const bwSet = new Set(bwDocIndices);
    const rebuilt: OrderItem[] = [];
    for (let idx = 0; idx < items.length; idx++) {
      if (idx === firstBwIdx) {
        rebuilt.push(parsedMerged);
      } else if (!bwSet.has(idx)) {
        rebuilt.push(items[idx]);
      }
    }
    items.splice(0, items.length, ...rebuilt);
  }

  // 1c. Emit consolidated Report Upload order item preserving per-file settings and separate B&W / Colour dispatch
  if (reportEntries.length > 0) {
    const reportBwTotal = Math.round(reportEntries.reduce((sum, r) => sum + Number(r.bwSubtotal || 0), 0) * 100) / 100;
    const reportColTotal = Math.round(reportEntries.reduce((sum, r) => sum + Number(r.colourSubtotal || 0), 0) * 100) / 100;
    const reportLineTotal = Math.round((reportBwTotal + reportColTotal) * 100) / 100;
    const totalReportPages = reportEntries.reduce((sum, r) => sum + Number(r.selectedPagesCount || r.contentPages || r.pages || 1), 0);
    const totalReportFullPages = reportEntries.reduce((sum, r) => sum + Number(r.fullFilePages || r.pages || 1), 0);
    const totalReportSheets = reportEntries.reduce((sum, r) => sum + Number(r.totalSheets || 1), 0);
    const totalBwPages = reportEntries.reduce((sum, r) => sum + Number(r.bwPagesCount || 0), 0);
    const totalColourPages = reportEntries.reduce((sum, r) => sum + Number(r.colourPagesCount || 0), 0);
    const allReportCloudIds = reportEntries.map(r => r.cloudId || r.fileId).filter(Boolean) as string[];
    const firstRep = reportEntries[0];
    const reportLabel = reportEntries.length === 1
      ? firstRep.name
      : `${reportEntries.length} Report Files (${firstRep.name} + ${reportEntries.length - 1} more)`;

    const reportItem: OrderItem = {
      id: `report-${firstRep.fileId}`,
      type: 'report',
      title: reportLabel,
      quantity: 1,
      specifications: {
        isReport: true,
        reportCount: reportEntries.length,
        pages: totalReportPages,
        fullFilePages: totalReportFullPages,
        contentPages: totalReportPages,
        selectedPagesCount: totalReportPages,
        pagesTotal: totalReportPages,
        totalSheets: totalReportSheets,
        bwPagesCount: totalBwPages,
        colourPagesCount: totalColourPages,
        copies: reportEntries.length === 1 ? firstRep.copies : 1,
        sides: reportEntries.every(r => r.sides === 'double') ? 'double' : 'single',
        sided: reportEntries.every(r => r.sides === 'double') ? 'double' : 'single',
        paper: 'A4',
        fileId: firstRep.fileId,
        cloudId: firstRep.cloudId,
        originalFilename: reportLabel,
        files: reportEntries,
        fileRefs: allReportCloudIds,
        colorMode: totalColourPages > 0 && totalBwPages > 0 ? 'custom' : totalColourPages > 0 ? 'colour' : 'bw',
        printInstructions: `Report Upload (${reportEntries.length} file${reportEntries.length > 1 ? 's' : ''}, ${totalReportPages}p, ${totalReportSheets} sheets · Split separately: ${totalBwPages}p B&W + ${totalColourPages}p Colour)`
      },
      computedPricing: {
        unitPrice: reportLineTotal,
        lineTotal: reportLineTotal,
        bwSubtotal: reportBwTotal,
        colourSubtotal: reportColTotal,
      },
      printInstructions: `Report Upload (${reportEntries.length} file${reportEntries.length > 1 ? 's' : ''}, ${totalReportPages}p, ${totalReportSheets} sheets · ${totalBwPages}p B&W + ${totalColourPages}p Colour separately)`
    };
    items.push(OrderItemSchema.parse(reportItem));
  }

  // 2. Process services
  for (let i = 0; i < (basket.services || []).length; i++) {
    const s = basket.services[i] as any;
    const sName = (s.name || s.title || '').toLowerCase();
    const sId = (s.id || s.category || '').toLowerCase();
    const sDetail = (s.detail || (s.details ? (typeof s.details === 'string' ? s.details : JSON.stringify(s.details)) : '')).toLowerCase();
    const qty = s.qty || s.quantity || 1;
    const unitPrice = s.price ?? 0;
    const lineTotal = Math.round(unitPrice * qty * 100) / 100;

    let type: OrderItem['type'] = 'typing_custom';
    let specs: any = {};
    let printInstructions = '';

    if ((sName.includes('photo') || sId.startsWith('photo') || sId === 'photo') && !sName.includes('photocopy')) {
      const attachedFileId = s.attachTo || s.attachedToFileId;
      if (attachedFileId && processedPhotoFileIds.has(attachedFileId)) {
        // Skip duplicate photo line because the photo sheet file was already emitted as a photo item
        continue;
      }
      if (processedPhotoFileIds.size > 0 && (basket.files || []).some(f => (f as any).isPhotoSheet)) {
        // Skip duplicate photo sheet service
        continue;
      }
      type = 'photo';
      const sizeMatch = sDetail.match(/(passport|stamp|4x6|5x7|a4)/i);
      const size = (sizeMatch ? sizeMatch[1].toLowerCase() : 'passport') as any;
      const paperType = sDetail.includes('matte') ? 'matte' : 'glossy';
      const attachedFile = (basket.files || []).find(f => f.id === attachedFileId);
      const photoCloudId = s.cloudId || (attachedFile as any)?.cloudId;
      specs = {
        size,
        paperType,
        copies: qty,
        fileId: attachedFileId,
        cloudId: photoCloudId
      } satisfies PhotoSpecs;
      printInstructions = `Photo print (${size}), ${qty} ${qty > 1 ? 'copies' : 'copy'}, ${paperType}`;
    } else if (sName.includes('binding') || sId.startsWith('binding') || sId === 'binding') {
      type = 'binding';
      const kind = (sName.includes('spiral') || sDetail.includes('spiral')) ? 'spiral' : (sName.includes('hard') || sDetail.includes('hard')) ? 'hard' : 'soft';
      const pageMatch = sDetail.match(/(\d+)\s*pages?/i);
      const pageCount = pageMatch ? Number(pageMatch[1]) : 1;
      const colorCover = sDetail.includes('color cover');
      specs = {
        kind,
        pageCount,
        colorCover,
        attachedToFileId: s.attachTo || s.attachedToFileId
      } satisfies BindingSpecs;
      printInstructions = `${kind.charAt(0).toUpperCase() + kind.slice(1)} binding (${pageCount} pages${colorCover ? ', color cover' : ''})`;
    } else if (sName.includes('lamination') || sId.startsWith('lamination') || sId === 'lamination') {
      type = 'lamination';
      const size = sDetail.includes('a3') ? 'A3' : sDetail.includes('id') ? 'ID' : 'A4';
      const thickness = sDetail.includes('thick') ? 'thick' : 'standard';
      specs = {
        size,
        thickness,
        quantity: qty,
        attachedToFileId: s.attachTo || s.attachedToFileId
      } satisfies LaminationSpecs;
      printInstructions = `${size} lamination (${thickness}), ${qty} pcs`;
    } else if (sName.includes('scan') || sId.startsWith('scan') || sId === 'scan') {
      type = 'scanning';
      const dpi = sDetail.includes('600') ? 600 : 300;
      const colour = sDetail.includes('bw') ? 'bw' : 'colour';
      const format = sDetail.includes('jpeg') ? 'jpeg' : 'pdf';
      const delivery = sDetail.includes('whatsapp') ? 'whatsapp' : sDetail.includes('email') ? 'email' : 'download';
      specs = {
        pages: qty,
        dpi,
        colour,
        format,
        delivery
      } satisfies ScanningSpecs;
      printInstructions = `Scan ${qty} pages at ${dpi} DPI (${colour}, ${format} via ${delivery})`;
    } else if (sName.includes('photocopy') || sId.startsWith('photocopy') || sId === 'photocopy') {
      type = 'photocopy';
      const sides = sDetail.includes('double') ? 'double' : 'single';
      const colour = sDetail.includes('colour') || sDetail.includes('color') ? 'colour' : 'bw';
      specs = {
        pages: qty,
        copies: 1,
        sides,
        colour
      } satisfies PhotocopySpecs;
      printInstructions = `Photocopy ${qty} pages (${colour}, ${sides === 'double' ? '2-sided' : '1-sided'})`;
    } else {
      type = 'typing_custom';
      specs = {
        description: (s.name || s.title || 'Custom Service') + (sDetail ? `: ${sDetail}` : ''),
        pagesEstimated: qty,
        urgency: sDetail.includes('urgent') ? 'urgent' : 'normal',
        notes: s.counterNote || sDetail
      } satisfies TypingCustomSpecs;
      printInstructions = `Typing / Custom service: ${s.name || s.title || 'Service'} (${qty} pages estimated)`;
    }

    const item: OrderItem = {
      id: s.id || (s.category ? `${s.category.toLowerCase()}-${i + 1}` : `srv-${i + 1}`),
      type,
      title: s.title || s.name || 'Service',
      quantity: qty,
      specifications: specs,
      computedPricing: {
        unitPrice,
        lineTotal
      },
      printInstructions
    };

    items.push(OrderItemSchema.parse(item));
  }

  return items;
}
