import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../agent/package.json', import.meta.url));
const { PDFDocument } = require('pdf-lib');

import {
  priceOrder,
  basketToOrderItems,
  parsePageRange,
  layoutSheets,
  defaultShopConfig,
} from '../packages/shared/dist/index.js';
import { processDocumentLayout, expandAndMergePdfParts, parsePageRange as agentParsePageRange } from '../agent/dist/src/layout.js';

async function run() {
  console.log('1) Testing pricing + orderItems exclusion of free blank separator pages & custom range...');
  const mergedFile = {
    id: 'merged-1',
    name: 'Notes_+_merged_2_files.pdf',
    size: 12000,
    type: 'pdf',
    pages: 6,
    colorPages: 0,
    colorDetection: 'done',
    isMergedDocument: true,
    hasPpt: true,
    separatorPages: [4],
    mergedSegments: [
      { id: 'f1', name: 'Notes.pdf', startPage: 1, endPage: 3, contentPages: 3, separatorPage: 4 },
      { id: 'f2', name: 'Slides.pptx', startPage: 5, endPage: 6, contentPages: 2, isPpt: true },
    ],
    settings: {
      copies: 1,
      colorMode: 'custom',
      colorPlan: { mode: 'custom', colorPages: [5, 6] },
      sided: 'single',
      paper: 'A4',
      orientation: 'portrait',
      nUp: 1,
      layout: 'standard',
      booklet: false,
      range: 'all',
      pageRotations: {},
    },
  };

  const pricing = priceOrder({ files: [mergedFile], services: [], rush: false }, defaultShopConfig);
  assert.equal(pricing.lines.length, 1, 'Merged document produces 1 clean line item');
  assert.equal(pricing.subtotal, 20.5, `Expected subtotal ₹20.50, got ₹${pricing.subtotal}`);

  const orderItems = basketToOrderItems({ files: [mergedFile], services: [], rush: false }, defaultShopConfig);
  assert.equal(orderItems.length, 1);
  assert.equal(orderItems[0].computedPricing.lineTotal, 20.5);
  assert.equal(orderItems[0].specifications.totalSheets, 6);
  assert.equal(orderItems[0].specifications.contentPages, 5);
  assert.deepEqual(orderItems[0].specifications.separatorPages, [4]);

  const rangedFile = {
    ...mergedFile,
    settings: { ...mergedFile.settings, range: '1-2, 5' },
  };
  const rangedPricing = priceOrder({ files: [rangedFile], services: [], rush: false }, defaultShopConfig);
  assert.equal(rangedPricing.subtotal, 11.0, `Expected ranged subtotal ₹11.00, got ₹${rangedPricing.subtotal}`);

  console.log('2) Testing Back-to-Back (2-2) separator parity on merged docs (File 2 never on back of File 1/separator)...');
  // Case: File 1 (2 pages = p1,p2) + Blank Sep (p3) + File 2 (2 pages = p4,p5) -> total 5 input pages
  const evenBoundaryPages = Array.from({ length: 5 }, (_, i) => ({
    pageNumber: i + 1,
    width: 210,
    height: 297,
    rotation: 0,
  }));
  const duplexLayout = layoutSheets({
    pages: evenBoundaryPages,
    paper: 'A4',
    sides: 'double',
    separatorPages: [3],
  });
  // Expected:
  // sheetIndex 1 (Front): [p1], sheetIndex 2 (Back): [p2] -> Physical Sheet 1
  // sheetIndex 3 (Front): [p3 sep], sheetIndex 4 (Back): [] padded empty -> Physical Sheet 2 (Blank separator sheet)
  // sheetIndex 5 (Front): [p4 File 2 start], sheetIndex 6 (Back): [p5] -> Physical Sheet 3
  assert.equal(duplexLayout.sheets[2].side, 'front');
  assert.equal(duplexLayout.sheets[2].pages[0].pageNumber, 3);
  assert.equal(duplexLayout.sheets[3].side, 'back');
  assert.equal(duplexLayout.sheets[3].pages.length, 0, 'Separator back padded empty on even boundary');
  assert.equal(duplexLayout.sheets[4].side, 'front');
  assert.equal(duplexLayout.sheets[4].pages[0].pageNumber, 4, 'File 2 starts strictly on fresh Sheet Front');

  const mergedPdfDoc = await PDFDocument.create();
  for (let i = 1; i <= 5; i++) mergedPdfDoc.addPage([595.28, 841.89]).drawText(i === 3 ? '' : `P${i}`);
  const mergedPdfBytes = await mergedPdfDoc.save();
  const agentDuplex = await processDocumentLayout(mergedPdfBytes, {
    sided: 'double',
    separatorPages: [3],
    colorMode: 'bw',
  });
  const agentDuplexOut = await PDFDocument.load(agentDuplex.parts[0].pdfBytes);
  assert.equal(agentDuplexOut.getPageCount(), 6, 'Agent pads separator back in 2-2 mode so 5 pages -> 6 faces (3 sheets)');

  console.log('3) Testing Report Upload separate per-file settings + split B&W/Colour merge in same order...');
  const rep1 = {
    id: 'rep-1',
    name: 'Chapter1_Report.pdf',
    cloudId: 'cid-rep-1',
    size: 5000,
    type: 'pdf',
    pages: 4,
    colorPages: 0,
    colorDetection: 'done',
    isReport: true,
    settings: {
      copies: 1,
      colorMode: 'bw',
      sided: 'single',
      paper: 'A4',
      orientation: 'auto',
      nUp: 1,
      layout: 'standard',
      booklet: false,
      range: '1-2',
      pageRotations: {},
    },
  };
  const rep2 = {
    id: 'rep-2',
    name: 'Graphs_Colour.pdf',
    cloudId: 'cid-rep-2',
    size: 8000,
    type: 'pdf',
    pages: 2,
    colorPages: 2,
    colorDetection: 'done',
    isReport: true,
    settings: {
      copies: 1,
      colorMode: 'color',
      sided: 'double',
      paper: 'A4',
      orientation: 'auto',
      nUp: 1,
      layout: 'standard',
      booklet: false,
      range: 'all',
      pageRotations: {},
    },
  };
  const reportOrderItems = basketToOrderItems({ files: [rep1, rep2], services: [], rush: false }, defaultShopConfig);
  assert.equal(reportOrderItems.length, 1);
  assert.equal(reportOrderItems[0].type, 'report');
  assert.equal(reportOrderItems[0].specifications.files.length, 2, 'Report files stay separate with own settings');
  assert.equal(reportOrderItems[0].specifications.bwPagesCount, 2, 'Rep1 range 1-2 counted as 2 B&W pages');
  assert.equal(reportOrderItems[0].specifications.colourPagesCount, 2, 'Rep2 counted as 2 Colour pages');
  assert.equal(reportOrderItems[0].computedPricing.lineTotal, 19.0, '2 B&W (3.00) + 2 Colour (16.00) = 19.00');

  // Verify expandAndMergePdfParts keeps B&W and Colour merged separately per role
  const pdfA = await (async () => { const d = await PDFDocument.create(); d.addPage(); return d.save(); })();
  const pdfB = await (async () => { const d = await PDFDocument.create(); d.addPage(); d.addPage(); return d.save(); })();
  const splitMerged = await expandAndMergePdfParts([
    { role: 'bw', duplex: 'simplex', copies: 1, pdfBytes: pdfA, pageCount: 1, pagesList: [1] },
    { role: 'colour', duplex: 'simplex', copies: 1, pdfBytes: pdfB, pageCount: 2, pagesList: [1, 2] },
    { role: 'bw', duplex: 'simplex', copies: 1, pdfBytes: pdfA, pageCount: 1, pagesList: [2] },
    { role: 'colour', duplex: 'simplex', copies: 1, pdfBytes: pdfA, pageCount: 1, pagesList: [3] },
  ]);
  assert.equal(splitMerged.length, 2, 'All B&W parts merge into 1 B&W batch and all Colour parts merge into 1 Colour batch');
  assert.equal(splitMerged.find(p => p.role === 'bw')?.pageCount, 2);
  assert.equal(splitMerged.find(p => p.role === 'colour')?.pageCount, 3);

  console.log('4) Testing PPT Portrait & Landscape imposition...');
  const pptPages = [
    { pageNumber: 1, width: 338.67, height: 190.5, rotation: 0 },
    { pageNumber: 2, width: 338.67, height: 190.5, rotation: 0 },
  ];
  assert.equal(layoutSheets({ pages: pptPages, paper: 'A4', orientation: 'portrait', sides: 'single' }).sheetOrientation, 'portrait');
  assert.equal(layoutSheets({ pages: pptPages, paper: 'A4', orientation: 'landscape', sides: 'single' }).sheetOrientation, 'landscape');
  const landscapePdf = await PDFDocument.create();
  landscapePdf.addPage([960, 540]).drawText('Slide 1');
  landscapePdf.addPage([960, 540]).drawText('Slide 2');
  landscapePdf.addPage([960, 540]).drawText('Slide 3');
  const agentPortrait = await processDocumentLayout(await landscapePdf.save(), { orientation: 'portrait', range: '1, 3', colorMode: 'bw' });
  assert.equal(agentPortrait.totalPages, 2);
  const outDoc = await PDFDocument.load(agentPortrait.parts[0].pdfBytes);
  const p0Size = outDoc.getPage(0).getSize();
  assert.ok(p0Size.height > p0Size.width);
  assert.equal(outDoc.getPage(0).getRotation().angle, 0);
  assert.deepEqual(agentParsePageRange('1 to 3, 5', 6), [1, 2, 3, 5]);
  assert.deepEqual(agentParsePageRange('last 2', 6), [5, 6]);
  assert.deepEqual(parsePageRange('1-2, 5-6', 6).pages, [1, 2, 5, 6]);

  console.log('5) Verifying Student & Staff UI updates (Other Services removed, Report Upload added, Keyboard fix, Photo 1+Custom, Refresh)...');
  const entrySrc = fs.readFileSync(path.resolve('student/src/features/entry/Entry.tsx'), 'utf8');
  assert.ok(!entrySrc.includes('Other Services'), 'Entry removes Other Services tab');
  assert.ok(entrySrc.includes('"Report"'), 'Entry includes Report tab');

  const routerSrc = fs.readFileSync(path.resolve('student/src/app/router.tsx'), 'utf8');
  assert.ok(routerSrc.includes('initialLayout="1"') && routerSrc.includes('ReportUpload'), 'Router defaults PhotoTool to 1 and mounts ReportUpload');
  assert.ok(!routerSrc.includes('OtherServices'), 'Router removes OtherServices');

  const appSrc = fs.readFileSync(path.resolve('student/src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('keyboard-open') && appSrc.includes('visualViewport'), 'Student App handles software keyboard without hiding UI');

  const uploadSrc = fs.readFileSync(path.resolve('student/src/features/entry/Uploading.tsx'), 'utf8');
  assert.ok(uploadSrc.includes('maxProgressRef') && uploadSrc.includes('MIN_TRANSITION_MS') && uploadSrc.includes('isReport'), 'Monotonic real-progress verification skips merging isReport files');

  const photoToolSrc = fs.readFileSync(path.resolve('student/src/features/photos/PhotoTool.tsx'), 'utf8');
  assert.ok(photoToolSrc.includes('initialLayout = "1"'), 'PhotoTool defaults to 1 slot');
  assert.ok(
    photoToolSrc.indexOf('"Custom":') > photoToolSrc.indexOf('"4":') &&
    photoToolSrc.indexOf('"Custom":') < photoToolSrc.indexOf('"Passport 8-up":'),
    'Custom button positioned right after 1, 2, 4'
  );
  assert.ok(photoToolSrc.includes('multiple={!isCardLayout}') && photoToolSrc.includes('slotTransforms'), 'PhotoTool supports multiple photos & per-cell customization');

  const staffAppSrc = fs.readFileSync(path.resolve('staff/src/App.tsx'), 'utf8');
  assert.ok(!staffAppSrc.includes('"binding"') && !staffAppSrc.includes('"lamination"') && !staffAppSrc.includes('"scanning"'), 'Staff removes binding/lamination/scanning tables & toggles');
  assert.ok(!staffAppSrc.includes('className="next-up-bar"') && !staffAppSrc.includes('function FeedbackToast'), 'Staff removes next-up bar and toast notifications completely');
  assert.ok(staffAppSrc.includes('id: "report"') && staffAppSrc.includes('downloadFullReportsForJob'), 'Staff adds Reports table and full Download Reports button');
  assert.ok(staffAppSrc.includes('downloadStaffReceiptPdf(job)') && staffAppSrc.includes('REFRESH') && staffAppSrc.includes('kind="reject"') && staffAppSrc.includes('<span>REPORT</span>'), 'Staff includes native Receipt, Report, Refresh button, and corner Reject');

  const apiIndexSrc = fs.readFileSync(path.resolve('functions/api/index.js'), 'utf8');
  assert.ok(apiIndexSrc.includes("req.headers['x-device-id']") && apiIndexSrc.includes('ipCreations.length >= 30'), 'Backend rush concurrency scoped by deviceId without 429 shared NAT blocks');

  console.log('✅ All verification assertions passed!');
}

run().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
