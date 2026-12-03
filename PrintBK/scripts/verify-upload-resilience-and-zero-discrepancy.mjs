import assert from 'assert';
import { priceOrder } from '../functions/api/shared/pricing.js';
import { basketToOrderItems } from '../functions/api/shared/orderItems.js';
import { defaultShopConfig } from '../functions/api/shared/defaultConfig.js';
import { PrintFileSchema } from '../packages/shared/src/schemas.ts';

console.log('=== PrintBK Resilient Upload & Parity Test Suite ===\n');

// 1. Schema Validation for Upload Progress & Status
console.log('1. Testing PrintFileSchema with upload tracking fields...');
const validFile = {
  id: 'test-file-1',
  name: 'document.pdf',
  size: 1048576,
  type: 'pdf',
  pages: 5,
  cloudId: 'cloud_12345',
  uploadProgress: 100,
  uploadStatus: 'completed',
  settings: {
    copies: 1,
    colorMode: 'bw',
    sided: 'single',
    paper: 'A4',
    orientation: 'auto',
    nUp: 1,
    layout: 'standard',
    booklet: false,
    range: 'all',
    pageRotations: {}
  }
};

const parsed = PrintFileSchema.parse(validFile);
assert.strictEqual(parsed.uploadProgress, 100, 'uploadProgress should parse cleanly');
assert.strictEqual(parsed.uploadStatus, 'completed', 'uploadStatus should parse cleanly');
console.log('✓ PrintFileSchema correctly validates uploadStatus and uploadProgress');

// 2. Exact Pricing Parity across all Photo Layouts & Papers
console.log('\n2. Testing Pricing Parity across photo layouts, colour modes & substrates...');
const photoScenarios = [
  { name: 'Passport 8-up Colour (A4 Standard Photo)', layout: 'Passport 8-up', colorMode: 'colour', paper: 'A4', baseRate: 40, expected: 40 },
  { name: 'Passport 8-up B&W (A4 Standard Photo)', layout: 'Passport 8-up', colorMode: 'bw', paper: 'A4', baseRate: 40, expected: 20 },
  { name: 'Passport 8-up Colour (Glossy 2x Substrate)', layout: 'Passport 8-up', colorMode: 'colour', paper: 'Glossy', baseRate: 40, expected: 80 },
  { name: 'Passport 8-up B&W (Glossy 2x Substrate)', layout: 'Passport 8-up', colorMode: 'bw', paper: 'Glossy', baseRate: 40, expected: 40 },
  { name: '4-Photos Equal Colour', layout: '4', colorMode: 'colour', paper: 'A4', baseRate: 20, expected: 20 },
  { name: '4-Photos Equal B&W', layout: '4', colorMode: 'bw', paper: 'A4', baseRate: 20, expected: 10 },
  { name: '4x6 Borderless Photo Colour', layout: '4×6', colorMode: 'colour', paper: '4x6', baseRate: 30, expected: 30 },
  { name: '4x6 Borderless Photo B&W', layout: '4×6', colorMode: 'bw', paper: '4x6', baseRate: 30, expected: 15 },
  { name: 'Full Page Photo A4 Colour', layout: '1', colorMode: 'colour', paper: 'A4', baseRate: 10, expected: 10 },
  { name: 'Full Page Photo A4 B&W', layout: '1', colorMode: 'bw', paper: 'A4', baseRate: 10, expected: 5 },
  { name: 'A3 Poster Large Format Photo Colour (2x multiplier)', layout: '1', colorMode: 'colour', paper: 'A3', baseRate: 10, expected: 20 }
];

for (const sc of photoScenarios) {
  const basket = {
    files: [{
      id: `file_${sc.name}`,
      name: `${sc.name}.jpg`,
      pages: 1,
      isPhotoSheet: true,
      photoLayout: sc.layout,
      photoUnitPrice: sc.baseRate,
      cloudId: 'cloud_test_id',
      settings: { copies: 1, colorMode: sc.colorMode, paper: sc.paper }
    }],
    services: []
  };

  const pricing = priceOrder(basket, defaultShopConfig);
  const items = basketToOrderItems(basket, defaultShopConfig);

  assert.strictEqual(
    pricing.total,
    sc.expected,
    `priceOrder mismatch for ${sc.name}: got ${pricing.total}, expected ${sc.expected}`
  );
  assert.strictEqual(
    items[0].computedPricing.lineTotal,
    sc.expected,
    `basketToOrderItems lineTotal mismatch for ${sc.name}: got ${items[0].computedPricing.lineTotal}, expected ${sc.expected}`
  );
  console.log(`✓ ${sc.name.padEnd(52)} = ₹${pricing.total.toFixed(2)} (Exact Parity)`);
}

// 3. Document Pricing Parity
console.log('\n3. Testing Document Pricing Parity (B&W and Colour)...');
const docScenarios = [
  { name: '5 Pages B&W Single', pages: 5, colorMode: 'bw', sided: 'single', copies: 1, expected: 7.50 },
  { name: '10 Pages B&W Double', pages: 10, colorMode: 'bw', sided: 'double', copies: 1, expected: 8.50 }, // 5 sheets * 1.70 duplex
  { name: '4 Pages Colour Single', pages: 4, colorMode: 'colour', sided: 'single', copies: 1, expected: 32.00 }
];

for (const sc of docScenarios) {
  const basket = {
    files: [{
      id: `doc_${sc.name}`,
      name: `${sc.name}.pdf`,
      pages: sc.pages,
      cloudId: 'cloud_doc_123',
      settings: { copies: sc.copies, colorMode: sc.colorMode, sided: sc.sided, paper: 'A4' }
    }],
    services: []
  };
  const pricing = priceOrder(basket, defaultShopConfig);
  const items = basketToOrderItems(basket, defaultShopConfig);
  assert.strictEqual(pricing.total, sc.expected, `Mismatch for ${sc.name}: got ${pricing.total}, expected ${sc.expected}`);
  assert.strictEqual(items[0].computedPricing.lineTotal, sc.expected, `Items lineTotal mismatch for ${sc.name}`);
  console.log(`✓ ${sc.name.padEnd(52)} = ₹${pricing.total.toFixed(2)} (Exact Parity)`);
}

console.log('\n=== ALL PARITY AND INTEGRITY CHECKS PASSED (14/14) ===\n');
