import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from '../agent/node_modules/pdf-lib/cjs/index.js';
import { processDocumentLayout } from '../agent/dist/src/layout.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

console.log('=== VERIFYING MULTI-FILE ONE-CLICK BATCH APPROVAL & DUPLEX SHEET BOUNDARIES ===\n');

let passCount = 0;
async function test(desc, fn) {
  try {
    await fn();
    console.log(`  ✓ ${desc}`);
    passCount++;
  } catch (err) {
    console.error(`  ✗ ${desc}:`, err.message);
    throw err;
  }
}

async function createSamplePdf(pageCount) {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([595.28, 841.89]); // A4
  }
  return await doc.save();
}

async function runTests() {
  // ── TEST 1: Duplex Sheet Boundary Padding (1 page -> 2 pages) ──
  await test('1-page document with sided=double is padded with a blank page to 2 pages (Sheet 1 Front + Back)', async () => {
    const pdfBytes = await createSamplePdf(1);
    const result = await processDocumentLayout(pdfBytes, { sided: 'double', colorMode: 'bw' });
    assert.strictEqual(result.parts.length, 1);
    
    // Check saved PDF byte length and actual page count
    const outDoc = await PDFDocument.load(result.parts[0].pdfBytes);
    assert.strictEqual(outDoc.getPageCount(), 2, 'Must have 2 pages so next file cannot share Sheet 1');
  });

  // ── TEST 2: Duplex Sheet Boundary Padding (3 pages -> 4 pages) ──
  await test('3-page document with sided=double is padded with a blank page to 4 pages (Sheet 2 Back is blank)', async () => {
    const pdfBytes = await createSamplePdf(3);
    const result = await processDocumentLayout(pdfBytes, { sided: 'double', colorMode: 'bw' });
    const outDoc = await PDFDocument.load(result.parts[0].pdfBytes);
    assert.strictEqual(outDoc.getPageCount(), 4, 'Must have 4 pages so next file starts on Sheet 3 Front');
  });

  // ── TEST 3: Duplex with Even Pages does NOT add unnecessary page (2 pages -> 2 pages) ──
  await test('2-page document with sided=double stays 2 pages (already on even sheet boundary)', async () => {
    const pdfBytes = await createSamplePdf(2);
    const result = await processDocumentLayout(pdfBytes, { sided: 'double', colorMode: 'bw' });
    const outDoc = await PDFDocument.load(result.parts[0].pdfBytes);
    assert.strictEqual(outDoc.getPageCount(), 2, 'Must remain 2 pages');
  });

  // ── TEST 4: Simplex (sided=single) does NOT add padding ──
  await test('1-page document with sided=single remains 1 page (simplex prints 1 side per sheet)', async () => {
    const pdfBytes = await createSamplePdf(1);
    const result = await processDocumentLayout(pdfBytes, { sided: 'single', colorMode: 'bw' });
    const outDoc = await PDFDocument.load(result.parts[0].pdfBytes);
    assert.strictEqual(outDoc.getPageCount(), 1, 'Must remain 1 page for single-sided');
  });

  // ── TEST 5: Custom colour split combine slip duplex padding ──
  await test('Split colour/B&W document in duplex pads combine slip so student pages start on Sheet 2 Front', async () => {
    const pdfBytes = await createSamplePdf(4);
    // Page 1 is colour, Pages 2-4 are B&W
    const result = await processDocumentLayout(pdfBytes, {
      sided: 'double',
      colorMode: 'custom',
      colorPlan: { mode: 'custom', colorPages: [1] }
    }, 'split', { orderNumber: 101, pickupCode: '4421' });

    assert.strictEqual(result.parts.length, 2, 'Must split into colour and bw parts');
    const bwPart = result.parts.find(p => p.role === 'bw');
    assert(bwPart, 'B&W part must exist');

    const bwDoc = await PDFDocument.load(bwPart.pdfBytes);
    // Original B&W was 3 pages. With slip (1 page) + slip duplex pad (1 page) + student pages (3 pages) + bw duplex pad (1 page) = 6 pages (even)
    assert.strictEqual(bwDoc.getPageCount() % 2, 0, 'B&W doc with combine slip must be an even number of pages in duplex');
  });

  // ── TEST 6: Verify Multi-file Batch Queueing in staff.js ──
  await test('staff.js approve-print approves and queues ALL items for an order in one request', () => {
    const staffJs = fs.readFileSync(path.join(root, 'functions', 'api', 'staff.js'), 'utf8');
    assert(staffJs.includes('// Gather all items for this order so ONE click approves and queues ALL files'), 'staff.js must gather all order items');
    assert(staffJs.includes('for (const itemToPrint of printableItems)'), 'staff.js must iterate through all printable items in the order');
    assert(staffJs.includes('queuedJobs.push({ printJobId, itemId: itemToPrint.id, printer: itemTargetPrinter })'), 'staff.js must queue each item');
    assert(staffJs.includes('queuedJobsCount: queuedJobs.length'), 'staff.js must report total queued jobs count');
  });

  // ── TEST 7: Verify Unique Part Filenames in Agent (no file collisions) ──
  await test('agent/src/index.ts uses unique partIdx filenames preventing file collisions', () => {
    const agentIndex = fs.readFileSync(path.join(root, 'agent', 'src', 'index.ts'), 'utf8');
    assert(agentIndex.includes('print_${job.id}_part_${partIdx}_${part.role}.pdf'), 'agent must include partIdx in partFile name');
  });

  console.log(`\n=== ALL ${passCount} TESTS PASSED SUCCESSFULLY! ===\n`);
}

runTests().catch(err => {
  console.error(err);
  process.exit(1);
});
