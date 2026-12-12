import fs from 'fs';
import path from 'path';
import assert from 'assert';
import { PDFDocument } from 'pdf-lib';
import { buildSumatraSettings } from './sumatra';
import { parsePageRange, processDocumentLayout, expandAndMergePdfParts } from './layout';
import { resolveTargetPrinterForPart } from './index';
import { cleanJobFiles, sweepTempDirectory } from './sweeper';
import { executeDryRunPrint } from './dryrun';

async function runUnitTests() {
  console.log('--- Running Agent Unit Tests ---');

  // Test 1: SumatraPDF CLI argument builder
  console.log('Test 1: buildSumatraSettings...');
  const s1 = buildSumatraSettings({ copies: 1, duplex: 'simplex', color: 'monochrome', paper: 'A4' });
  assert.strictEqual(s1, 'simplex,monochrome,paper=A4,fit');

  const s2 = buildSumatraSettings({ copies: 3, duplex: 'duplexlong', color: 'color', paper: 'Legal', range: '1-5' });
  assert.strictEqual(s2, '3x,duplexlong,color,paper=Legal,1-5,fit');

  const s3 = buildSumatraSettings({ duplex: 'duplexshort', tray: 'Tray 2', scale: 'noscale' });
  assert.strictEqual(s3, 'duplexshort,tray=Tray 2,noscale');
  console.log('  ✓ buildSumatraSettings correctly formats all CLI settings');

  // Test 2: Page range parser
  console.log('Test 2: parsePageRange...');
  assert.deepStrictEqual(parsePageRange('all', 5), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual(parsePageRange('1-3, 5', 5), [1, 2, 3, 5]);
  assert.deepStrictEqual(parsePageRange('2, 4-6, 99', 6), [2, 4, 5, 6]);
  console.log('  ✓ parsePageRange correctly parses and bounds ranges');

  // Test 3: Layout engine & Colour Plan splitting
  console.log('Test 3: processDocumentLayout with Colour Plan splitting...');
  const sampleDoc = await PDFDocument.create();
  sampleDoc.addPage([595, 842]); // Page 1 (B&W)
  sampleDoc.addPage([595, 842]); // Page 2 (Colour)
  sampleDoc.addPage([595, 842]); // Page 3 (B&W)
  const samplePdfBytes = await sampleDoc.save();

  // A. Split mode (Colour page 2 split from B&W pages 1 & 3)
  const splitResult = await processDocumentLayout(
    samplePdfBytes,
    {
      colorMode: 'custom',
      colorPlan: { mode: 'custom', colorPages: [2] },
      range: 'all'
    },
    'split',
    { orderNumber: 1042, pickupCode: '4242' }
  );

  assert.strictEqual(splitResult.totalPages, 3);
  assert.strictEqual(splitResult.parts.length, 2);

  const colourPart = splitResult.parts.find(p => p.role === 'colour');
  const bwPart = splitResult.parts.find(p => p.role === 'bw');

  assert.ok(colourPart, 'Should have a colour part');
  assert.ok(bwPart, 'Should have a B&W part');
  assert.strictEqual(colourPart.pageCount, 1);
  assert.deepStrictEqual(colourPart.pagesList, [2]);

  // B&W part has 2 clean content pages (zero combine slip inserted)
  const bwDocLoaded = await PDFDocument.load(bwPart.pdfBytes);
  assert.strictEqual(bwDocLoaded.getPageCount(), 2);
  console.log('  ✓ Colour plan splitting produced clean separate colour & B&W parts without combine slip');

  // B. Unified colour mode (all pages sent to colour printer)
  const unifiedResult = await processDocumentLayout(
    samplePdfBytes,
    {
      colorMode: 'custom',
      colorPlan: { mode: 'custom', colorPages: [2] },
      range: 'all'
    },
    'colour'
  );
  assert.strictEqual(unifiedResult.parts.length, 1);
  assert.strictEqual(unifiedResult.parts[0].role, 'colour');
  assert.strictEqual(unifiedResult.parts[0].pageCount, 3);
  console.log('  ✓ Unified colour mode sends all pages to colour printer');

  // Test 4: Sweeper & immediate file cleanup
  console.log('Test 4: cleanJobFiles and sweepTempDirectory...');
  const testTmpDir = path.join(process.cwd(), 'work', 'unit_test_tmp');
  if (!fs.existsSync(testTmpDir)) fs.mkdirSync(testTmpDir, { recursive: true });

  const f1 = path.join(testTmpDir, 'temp1.bin');
  const f2 = path.join(testTmpDir, 'temp2.bin');
  fs.writeFileSync(f1, 'temp-content-1');
  fs.writeFileSync(f2, 'temp-content-2');

  assert.ok(fs.existsSync(f1));
  cleanJobFiles([f1]);
  assert.ok(!fs.existsSync(f1), 'File 1 should be immediately deleted');

  // Sweep with maxAge 0ms should delete f2
  const swept = sweepTempDirectory(testTmpDir, -1);
  assert.ok(swept >= 1, 'Sweeper should have removed file 2');
  assert.ok(!fs.existsSync(f2));
  fs.rmdirSync(testTmpDir);
  console.log('  ✓ File cleaner and directory sweeper functioned as expected');

  // Test 5: Dry-run execution
  console.log('Test 5: executeDryRunPrint...');
  const dryRunDir = path.join(process.cwd(), 'dry-run-test');
  let progressUpdates = 0;

  const dryResult = await executeDryRunPrint(
    'test-job-999',
    'EPSON L3150',
    { kind: 'document_colour', order_number: 1088, pickup_code: '8888' },
    splitResult.parts,
    dryRunDir,
    async (done, total) => {
      progressUpdates++;
    }
  );

  assert.ok(dryResult.success);
  assert.ok(fs.existsSync(dryResult.manifestPath));
  assert.ok(progressUpdates > 0, 'Should have received progress callbacks');

  const manifest = JSON.parse(fs.readFileSync(dryResult.manifestPath, 'utf8'));
  assert.strictEqual(manifest.orderNumber, 1088);
  assert.strictEqual(manifest.parts.length, 2);

  // Clean up dry-run test folder
  fs.rmSync(dryRunDir, { recursive: true, force: true });
  console.log('  ✓ Dry-run simulated execution generated valid manifest and part files');

  // Test 6: Zero cross-file printing without separator sheets (Document mergedSegments + Report multi-file)
  console.log('Test 6: Multi-file isolation without separator sheets (2-2 Back-to-Back & 1-1 Single)...');
  const mergedDoc = await PDFDocument.create();
  for (let p = 0; p < 5; p++) mergedDoc.addPage([595, 842]);
  const mergedBytes = await mergedDoc.save();

  // 6A: Merged Document 2-2 Back-to-Back (File1 = 3p [1..3], File2 = 2p [4..5], separatorPages = [])
  const docDoubleRes = await processDocumentLayout(mergedBytes, {
    colorMode: 'bw',
    sided: 'double',
    mergedSegments: [
      { name: 'Doc1.pdf', startPage: 1, endPage: 3 },
      { name: 'Doc2.pdf', startPage: 4, endPage: 5 }
    ],
    separatorPages: []
  });
  const docDoubleExpanded = await expandAndMergePdfParts(docDoubleRes.parts, 300, { insertSeparatorBetweenParts: false });
  assert.strictEqual(docDoubleExpanded.length, 2, 'Document 2-2 merged segments must spool as 2 separate StartDoc/EndDoc jobs');
  assert.deepStrictEqual(docDoubleExpanded[0].pagesList, [1, 2, 3]);
  assert.deepStrictEqual(docDoubleExpanded[1].pagesList, [4, 5]);
  const d0Pdf = await PDFDocument.load(docDoubleExpanded[0].pdfBytes);
  const d1Pdf = await PDFDocument.load(docDoubleExpanded[1].pdfBytes);
  assert.strictEqual(d0Pdf.getPageCount(), 3, 'File 1 (3p 2-2) stays strictly 3 pages with zero trailing white waste page');
  assert.strictEqual(d1Pdf.getPageCount(), 2, 'File 2 (2p 2-2) stays strictly in its own job');

  // 6B: Merged Document 1-1 Single (File1 = 3p [1..3], File2 = 2p [4..5], separatorPages = [])
  const docSingleRes = await processDocumentLayout(mergedBytes, {
    colorMode: 'bw',
    sided: 'single',
    mergedSegments: [
      { name: 'Doc1.pdf', startPage: 1, endPage: 3 },
      { name: 'Doc2.pdf', startPage: 4, endPage: 5 }
    ],
    separatorPages: []
  });
  const docSingleExpanded = await expandAndMergePdfParts(docSingleRes.parts, 300, { insertSeparatorBetweenParts: false });
  assert.strictEqual(docSingleExpanded.length, 2, 'Document 1-1 merged segments must spool as 2 separate jobs');
  assert.strictEqual((await PDFDocument.load(docSingleExpanded[0].pdfBytes)).getPageCount(), 3);
  assert.strictEqual((await PDFDocument.load(docSingleExpanded[1].pdfBytes)).getPageCount(), 2);

  // 6C: Report / Batch multi-file (3p 2-2 x2 copies + 2p 2-2 same role/duplex must isolate copies & files with zero white pages)
  const fA = await PDFDocument.create();
  for (let p = 0; p < 3; p++) fA.addPage([595, 842]);
  const fB = await PDFDocument.create();
  for (let p = 0; p < 2; p++) fB.addPage([595, 842]);
  const pA = await processDocumentLayout(await fA.save(), { colorMode: 'bw', sided: 'double', copies: 2 });
  const pB = await processDocumentLayout(await fB.save(), { colorMode: 'bw', sided: 'double', copies: 1 });
  const batchExpanded = await expandAndMergePdfParts([...pA.parts, ...pB.parts], 300, { insertSeparatorBetweenParts: false });
  assert.strictEqual(batchExpanded.length, 3, 'Odd-page duplex copies + File B isolate into 3 clean StartDoc/EndDoc jobs with zero white pages');
  assert.strictEqual((await PDFDocument.load(batchExpanded[0].pdfBytes)).getPageCount(), 3, 'File A copy 1 stays 3p');
  assert.strictEqual((await PDFDocument.load(batchExpanded[1].pdfBytes)).getPageCount(), 3, 'File A copy 2 stays 3p');
  assert.strictEqual((await PDFDocument.load(batchExpanded[2].pdfBytes)).getPageCount(), 2, 'File B remains completely separate 2-page job');

  // Test 7: A4 Paper Photo routing (B&W -> bw role, Colour -> photo role; 4x6 Passport -> photo role)
  console.log('Test 7: A4 Photo B&W vs Colour routing and Custom Range filtering...');
  const singlePhotoPdf = await PDFDocument.create();
  singlePhotoPdf.addPage([595.28, 841.89]);
  const singlePhotoBytes = await singlePhotoPdf.save();

  const a4BwRes = await processDocumentLayout(singlePhotoBytes, {
    kind: 'photo',
    paper: 'A4',
    photoLayout: 'a4_sheet',
    colorMode: 'bw',
  } as any);
  assert.strictEqual(a4BwRes.parts[0].role, 'bw', 'A4 B&W photo must route to bw role, not colour/photo');

  const a4BwMixedRes = await processDocumentLayout(singlePhotoBytes, {
    kind: 'photo',
    paper: 'A4',
    photoLayout: 'a4_sheet',
    colorMode: 'bw',
    orientation: 'portrait',
  } as any);
  assert.strictEqual(a4BwMixedRes.parts[0].role, 'bw', 'A4 B&W photo slow-path must also route strictly to bw role');

  const a4ColRes = await processDocumentLayout(singlePhotoBytes, {
    kind: 'photo',
    paper: 'A4',
    photoLayout: 'a4_sheet',
    colorMode: 'colour',
  } as any);
  assert.strictEqual(a4ColRes.parts[0].role, 'photo', 'A4 Colour photo routes to photo/colour role');

  const rangeRes = await processDocumentLayout(mergedBytes, {
    colorMode: 'bw',
    sided: 'double',
    range: '1-3',
  });
  assert.strictEqual(rangeRes.totalPages, 3, 'Custom range 1-3 on 5p doc prints only 3 pages with zero trailing white page');
  assert.strictEqual((await PDFDocument.load(rangeRes.parts[0].pdfBytes)).getPageCount(), 3);
  console.log('  ✓ Multi-file Document & Report isolation, A4 B&W routing, and Custom Range verified');

  // Test 8: Complete Printer Routing Matrix (Passport B&W vs Colour, Custom Range Colour vs B&W, Mixed Split, & Reports)
  console.log('Test 8: Deterministic printer routing across Passport, Custom Range, Split Colour, and Reports...');
  const profiles = {
    bw: 'HP-BW-Main',
    bw_small: 'HP-BW-Small',
    colour: 'Epson-Colour-Main',
    colour_small: 'Canon-Colour-Small',
    photo: 'Epson-Photo-A4',
    passport_photo: 'Selphy-Passport-4x6',
  };

  // 8A: Passport B&W vs Passport Colour
  const passportBwLayout = await processDocumentLayout(singlePhotoBytes, {
    kind: 'photo',
    paper: '4x6',
    photoLayout: 'Passport 8-up',
    photoSize: 'passport',
    colorMode: 'bw',
  } as any);
  assert.strictEqual(passportBwLayout.parts[0].role, 'bw', 'Passport B&W must emit role=bw (NOT photo/colour)');
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: passportBwLayout.parts[0].role,
      totalPartPages: 1,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: true,
      jobPrinter: 'Selphy-Passport-4x6',
      profiles,
    }),
    'HP-BW-Small',
    'Passport B&W (1p) must go to B&W printer, even if job.printer said Passport/Colour'
  );

  const passportColourLayout = await processDocumentLayout(singlePhotoBytes, {
    kind: 'photo',
    paper: '4x6',
    photoLayout: 'Passport 8-up',
    photoSize: 'passport',
    colorMode: 'colour',
  } as any);
  assert.strictEqual(passportColourLayout.parts[0].role, 'photo', 'Passport Colour emits role=photo');
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: passportColourLayout.parts[0].role,
      totalPartPages: 1,
      isPhotoOrder: true,
      isPassportPhotoOrder: true,
      isBwPhotoOrder: false,
      jobPrinter: '',
      profiles,
    }),
    'Selphy-Passport-4x6',
    'Passport Colour goes strictly to Passport 4x6 printer'
  );

  // 8B: Custom Range (2-4) with Colour & Custom Split Colour
  const customRangeColour = await processDocumentLayout(mergedBytes, {
    colorMode: 'color',
    sided: 'single',
    range: '2-4',
  });
  assert.strictEqual(customRangeColour.parts[0].role, 'colour', 'Custom range 2-4 full colour must keep role=colour');
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'colour',
      totalPartPages: 3,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'HP-BW-Main',
      profiles,
    }),
    'Canon-Colour-Small',
    'Colour custom range (3p) must go to Colour (<=10p) printer even if stale jobPrinter was B&W'
  );

  const customSplit = await processDocumentLayout(mergedBytes, {
    colorMode: 'custom',
    colorPlan: { mode: 'custom', colorPages: [3] },
    sided: 'single',
    range: '2-4',
  }, 'split');
  assert.strictEqual(customSplit.parts.length, 2, 'Custom range 2-4 with p.3 colour splits into Colour + B&W parts');
  assert.strictEqual(customSplit.parts[0].role, 'colour');
  assert.deepStrictEqual(customSplit.parts[0].pagesList, [3]);
  assert.strictEqual(customSplit.parts[1].role, 'bw');
  assert.deepStrictEqual(customSplit.parts[1].pagesList, [2, 4]);

  // 8C: Mixed mode='colour' when range excludes all custom colour pages must STILL go to B&W
  const rangeNoCol = await processDocumentLayout(mergedBytes, {
    colorMode: 'custom',
    colorPlan: { mode: 'custom', colorPages: [1] },
    range: '3-5',
  }, 'colour');
  assert.strictEqual(rangeNoCol.parts[0].role, 'bw', 'If custom range excludes all colour pages, route to B&W');

  // 8D: Large Colour vs Large B&W routing (>10 pages)
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'colour',
      totalPartPages: 15,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'HP-BW-Small',
      profiles,
    }),
    'Epson-Colour-Main',
    '15p Colour report/document must route to Main Colour printer, NOT <=10p or B&W'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'bw',
      totalPartPages: 15,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'Epson-Colour-Main',
      profiles,
    }),
    'HP-BW-Main',
    '15p B&W report/document must route to Main B&W printer, even if job.printer said Colour'
  );

  // 8E: A4 Photo B&W vs Colour + Zero Cross-Color Tolerance
  const a4BwLayout = await processDocumentLayout(singlePhotoBytes, {
    kind: 'photo',
    paper: 'A4',
    photoLayout: 'A4 Sheet',
    colorMode: 'bw',
  } as any);
  assert.strictEqual(a4BwLayout.parts[0].role, 'bw', 'A4 Photo B&W must emit role=bw');
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: a4BwLayout.parts[0].role,
      totalPartPages: 1,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: true,
      jobPrinter: 'Epson-Photo-A4',
      profiles,
    }),
    'HP-BW-Small',
    'A4 Photo B&W (<=10p) must route ONLY to B&W <=10p printer, even if jobPrinter said Photo'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'photo',
      totalPartPages: 1,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'HP-BW-Main',
      profiles,
    }),
    'Epson-Photo-A4',
    'A4 Photo Colour must route ONLY to A4 Photo printer, never B&W'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'photo',
      totalPartPages: 2,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'HP-BW-Main',
      profiles: { bw: 'HP-BW-Main', colour: 'Epson-Colour-Main', colour_small: 'Canon-Colour-Small' },
    }),
    'Canon-Colour-Small',
    'A4 Photo Colour (<=10p) without dedicated photo printer routes to Colour <=10p, never B&W'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'photo',
      totalPartPages: 1,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'HP-BW-Main',
      profiles: { bw: 'HP-BW-Main', bw_small: 'HP-BW-Small' },
    }),
    '',
    'Zero cross-color tolerance: Colour/Photo job returns empty instead of falling back to B&W printer'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'bw',
      totalPartPages: 1,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'Epson-Photo-A4',
      profiles: { colour: 'Epson-Colour-Main', photo: 'Epson-Photo-A4' },
    }),
    '',
    'Zero cross-color tolerance: B&W job returns empty instead of falling back to Colour/Photo printer'
  );

  // 8F: Dedicated A4 Photo B&W printer (photo_bw) + zero cross-routing
  const profilesWithPhotoBw = {
    ...profiles,
    photo_bw: 'Canon-Photo-BW',
  };
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'bw',
      totalPartPages: 2,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: true,
      jobPrinter: 'Epson-Photo-A4',
      profiles: profilesWithPhotoBw,
    }),
    'Canon-Photo-BW',
    'A4 Photo B&W must route STRICTLY to dedicated A4 Photo (B&W) printer when configured'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'photo',
      totalPartPages: 2,
      isPhotoOrder: true,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      jobPrinter: 'Canon-Photo-BW',
      profiles: profilesWithPhotoBw,
    }),
    'Epson-Photo-A4',
    'A4 Photo Colour must route STRICTLY to A4 Photo Colour printer even if jobPrinter said photo_bw'
  );

  // 8G: Same-order mixed page count consolidation (forceMainBw / forceMainColour, strictly within color family)
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'bw',
      totalPartPages: 4,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      forceMainBw: true,
      forceMainColour: false,
      jobPrinter: 'HP-BW-Small',
      profiles: profilesWithPhotoBw,
    }),
    'HP-BW-Main',
    '4p B&W part in an order with >10p B&W consolidates onto Main B&W (>10p) printer'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'colour',
      totalPartPages: 4,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      forceMainBw: true,
      forceMainColour: false,
      jobPrinter: 'Canon-Colour-Small',
      profiles: profilesWithPhotoBw,
    }),
    'Canon-Colour-Small',
    'forceMainBw must NEVER push a Colour <=10p part onto B&W or Main Colour printer'
  );
  assert.strictEqual(
    resolveTargetPrinterForPart({
      partRole: 'colour',
      totalPartPages: 3,
      isPhotoOrder: false,
      isPassportPhotoOrder: false,
      isBwPhotoOrder: false,
      forceMainBw: false,
      forceMainColour: true,
      jobPrinter: 'Canon-Colour-Small',
      profiles: profilesWithPhotoBw,
    }),
    'Epson-Colour-Main',
    '3p Colour part in an order with >10p Colour consolidates onto Main Colour (>10p) printer'
  );

  // 8H: Forced PDF Orientation (Landscape & Portrait) normalization via processDocumentLayout
  const { PDFDocument: CheckPdfDoc } = require('pdf-lib');
  const mixedOrientSrc = await CheckPdfDoc.create();
  mixedOrientSrc.addPage([595.28, 841.89]).drawText('Portrait Source Page');
  const mixedOrientBytes = Buffer.from(await mixedOrientSrc.save());
  const forcedLandscape = await processDocumentLayout(
    mixedOrientBytes,
    { kind: 'document', paper: 'A4', orientation: 'landscape', colorMode: 'bw' } as any
  );
  const outLandDoc = await CheckPdfDoc.load(forcedLandscape.parts[0].pdfBytes);
  const landSize = outLandDoc.getPage(0).getSize();
  assert.ok(landSize.width > landSize.height, `Forced landscape PDF page must have width > height, got ${landSize.width}x${landSize.height}`);

  const landSrcDoc = await CheckPdfDoc.create();
  landSrcDoc.addPage([841.89, 595.28]).drawText('Landscape Source Page');
  const landSrcBytes = Buffer.from(await landSrcDoc.save());
  const forcedPortrait = await processDocumentLayout(
    landSrcBytes,
    { kind: 'document', paper: 'A4', orientation: 'portrait', colorMode: 'bw' } as any
  );
  const outPortDoc = await CheckPdfDoc.load(forcedPortrait.parts[0].pdfBytes);
  const portSize = outPortDoc.getPage(0).getSize();
  assert.ok(portSize.height > portSize.width, `Forced portrait PDF page must have height > width, got ${portSize.width}x${portSize.height}`);
  console.log('  ✓ Complete Passport, A4 Photo B&W/Colour, Mixed Consolidation, Forced PDF Orientation, Custom Range, Split Colour, Report, and Zero Cross-Color matrix verified');

  console.log('\n🎉 All Agent Unit Tests passed successfully!\n');
}

runUnitTests().catch(err => {
  console.error('❌ Agent unit tests failed:', err);
  process.exit(1);
});
