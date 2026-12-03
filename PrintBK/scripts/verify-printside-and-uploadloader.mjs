import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

console.log('=== VERIFYING 1-1 AND 2-2 PRINT SIDE SELECTION & 5-SECOND UPLOAD CHECK LOADER ===\n');

let passCount = 0;
function test(desc, fn) {
  try {
    fn();
    console.log(`  ✓ ${desc}`);
    passCount++;
  } catch (err) {
    console.error(`  ✗ ${desc}:`, err.message);
    throw err;
  }
}

// 1. Verify Basket.tsx contents
const basketFile = path.join(root, 'student', 'src', 'features', 'basket', 'Basket.tsx');
const basketContent = fs.readFileSync(basketFile, 'utf8');

test('Basket.tsx contains 1-1 (1-Sided) badge and label in getSidedOptions', () => {
  assert(basketContent.includes("badge: '1-1'"), 'Must include badge: 1-1');
  assert(basketContent.includes("label: '1-1 (1-Sided)'"), 'Must include label: 1-1 (1-Sided)');
  assert(basketContent.includes("badge: '2-2'"), 'Must include badge: 2-2');
  assert(basketContent.includes("label: '2-2 (2-Sided)'"), 'Must include label: 2-2 (2-Sided)');
});

test('Basket.tsx renders PRINT SIDES selector for isSinglePageDoc', () => {
  const singleDocSectionMatch = basketContent.match(/isSinglePageDoc\s*&&[\s\S]*?ORIENTATION/);
  assert(singleDocSectionMatch, 'Must find isSinglePageDoc section before ORIENTATION');
  assert(singleDocSectionMatch[0].includes('PRINT SIDES'), 'isSinglePageDoc must include PRINT SIDES');
  assert(singleDocSectionMatch[0].includes('1-1 · Single Sided'), 'Must show 1-1 label');
  assert(singleDocSectionMatch[0].includes('2-2 · Back-to-Back (Duplex)'), 'Must show 2-2 label');
});

test('Basket.tsx renders PRINT SIDES selector for isMultiPageDoc', () => {
  const multiDocSectionMatch = basketContent.match(/isMultiPageDoc\s*&&[\s\S]*?PAGES PER SHEET/);
  assert(multiDocSectionMatch, 'Must find isMultiPageDoc section');
  assert(multiDocSectionMatch[0].includes('PRINT SIDES'), 'isMultiPageDoc must include PRINT SIDES');
  assert(multiDocSectionMatch[0].includes('1-1 · Single Sided'), 'Must show 1-1 label');
  assert(multiDocSectionMatch[0].includes('2-2 · Back-to-Back (Duplex)'), 'Must show 2-2 label');
});

test('Basket.tsx displays 1-1 / 2-2 in document preview and subtitle badges', () => {
  assert(basketContent.includes("'2-2 Back-to-Back' : '1-1 Single-Sided'"), 'Document preview card must display 2-2 Back-to-Back / 1-1 Single-Sided');
  assert(basketContent.includes("{s.sided === 'double' ? '2-2 (2-Sided)' : '1-1 (1-Sided)'}"), 'Subtitle must display 2-2 (2-Sided) / 1-1 (1-Sided)');
});

// 2. Verify Uploading.tsx contents
const uploadingFile = path.join(root, 'student', 'src', 'features', 'entry', 'Uploading.tsx');
const uploadingContent = fs.readFileSync(uploadingFile, 'utf8');

test('Uploading.tsx implements exact 5-second check loader', () => {
  assert(uploadingContent.includes('TOTAL_DURATION_MS = 5000'), 'Must define 5000ms total duration');
  assert(uploadingContent.includes('go(\'basket\')'), 'Must auto-navigate to basket after 5s');
  assert(uploadingContent.includes('SMART SYSTEM CHECKS RUNNING'), 'Must display smart system checks');
});

test('Uploading.tsx covers page count, color analysis, and 1-1 / 2-2 print side checks', () => {
  assert(uploadingContent.includes('Page Count &amp; Document Geometry'), 'Must check page count & geometry');
  assert(uploadingContent.includes('Color vs B&amp;W Analysis'), 'Must check color vs B&W');
  assert(uploadingContent.includes('Print Side Defaults (1-1 / 2-2)'), 'Must check print side defaults');
  assert(uploadingContent.includes('Paper Sizing &amp; Spooler Readiness'), 'Must check spooler readiness');
});

test('Uploading.tsx provides Open Print Settings CTA button for instant progression', () => {
  assert(uploadingContent.includes('Open Print Settings'), 'Must provide immediate CTA button to open settings');
  assert(uploadingContent.includes('handleProceedNow'), 'Must handle manual proceed');
});

// 3. Verify filePicker.ts routes to uploading after upload completes
const filePickerFile = path.join(root, 'student', 'src', 'lib', 'filePicker.ts');
const filePickerContent = fs.readFileSync(filePickerFile, 'utf8');

test('filePicker.ts routes to uploading screen upon file addition', () => {
  assert(filePickerContent.includes("go('uploading')"), 'processAndAddFiles must navigate to uploading screen');
});

// 4. Verify Pricing Calculation for 1-1 (Single) and 2-2 (Double) across file formats
import { priceOrder } from '../functions/api/shared/pricing.js';
import { defaultShopConfig } from '../functions/api/shared/defaultConfig.js';

test('Single-page doc with 1-1 costs simplex rate (₹1.50)', () => {
  const basket = {
    files: [{
      id: 'f1', name: 'id_card.pdf', pages: 1,
      settings: { copies: 1, colorMode: 'bw', sided: 'single', paper: 'A4' }
    }],
    services: [], rush: false
  };
  const res = priceOrder(basket, defaultShopConfig);
  assert.strictEqual(res.total, 1.50);
  assert(res.lines[0].formula.includes('1-1 Single-sided'));
});

test('Single-page doc with 2-2 costs duplex rate (₹0.85)', () => {
  const basket = {
    files: [{
      id: 'f1', name: 'id_card.pdf', pages: 1,
      settings: { copies: 1, colorMode: 'bw', sided: 'double', paper: 'A4' }
    }],
    services: [], rush: false
  };
  const res = priceOrder(basket, defaultShopConfig);
  assert.strictEqual(res.total, 0.85);
  assert(res.lines[0].formula.includes('2-2 Double-sided'));
});

test('Multi-page doc (10 pgs) with 1-1 costs 10 * ₹1.50 = ₹15.00', () => {
  const basket = {
    files: [{
      id: 'f2', name: 'assignment.pdf', pages: 10,
      settings: { copies: 1, colorMode: 'bw', sided: 'single', paper: 'A4' }
    }],
    services: [], rush: false
  };
  const res = priceOrder(basket, defaultShopConfig);
  assert.strictEqual(res.total, 15.00);
  assert(res.lines[0].formula.includes('1-1 Single-sided'));
});

test('Multi-page doc (10 pgs) with 2-2 costs 10 * ₹0.85 = ₹8.50', () => {
  const basket = {
    files: [{
      id: 'f2', name: 'assignment.pdf', pages: 10,
      settings: { copies: 1, colorMode: 'bw', sided: 'double', paper: 'A4' }
    }],
    services: [], rush: false
  };
  const res = priceOrder(basket, defaultShopConfig);
  assert.strictEqual(res.total, 8.50);
  assert(res.lines[0].formula.includes('2-2 Double-sided'));
});

// 5. Verify Staff App display of 1-1 and 2-2
const staffAppFile = path.join(root, 'staff', 'src', 'App.tsx');
const staffAppContent = fs.readFileSync(staffAppFile, 'utf8');

test('Staff App.tsx displays 1-1 Single and 2-2 Double in job tables and receipts', () => {
  assert(staffAppContent.includes('"2-2 Double · long edge" : "1-1 Single"'), 'Must format table side values with 2-2 Double and 1-1 Single');
  assert(staffAppContent.includes('isDuplex ? "2-2 Double-sided" : "1-1 Single-sided"'), 'Must format physical sheets receipt with 2-2 / 1-1');
});

console.log(`\n=== ALL ${passCount} TESTS PASSED SUCCESSFULLY! ===\n`);
