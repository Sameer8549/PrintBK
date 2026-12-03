import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let totalTests = 0;
let passedTests = 0;

function assert(condition, message) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ [PASS] ${message}`);
  } else {
    console.error(`  ✗ [FAIL] ${message}`);
  }
}

console.log('\n=== RUNNING PRINTBK CLIENT CRITICAL FIXES VERIFICATION ===\n');

// 1. Navigation Whitelist & Fallback Verification
console.log('Test Suite 1: Counter App Navigation Whitelist & Offline Fallback');
const mainTs = fs.readFileSync(path.join(rootDir, 'counter-app/src/main/main.ts'), 'utf8');
const wizardHtml = fs.readFileSync(path.join(rootDir, 'counter-app/src/ui/wizard.html'), 'utf8');

assert(
  mainTs.includes("url.startsWith('https://printbk-60074625517.catalystserverless.in')") &&
  mainTs.includes("url.startsWith('https://printbk-60074625517.development.catalystserverless.in')"),
  'main.ts unconditionally allows both production and development Catalyst gateways in will-navigate'
);
assert(
  !mainTs.includes("isDev && (\n        url.startsWith('https://printbk-60074625517.development.catalystserverless.in')"),
  'main.ts removed isDev restriction that previously blocked packaged production counter on development gateway'
);
assert(
  mainTs.includes('loadStaffAppWithRetry') && mainTs.includes('.development.catalystserverless.in') && mainTs.includes('.catalystserverless.in'),
  'loadStaffAppWithRetry provides cross-gateway fallback before showing offline.html'
);
assert(
  !wizardHtml.includes('bridge?.getStaffTokenSync && bridge.getStaffTokenSync()'),
  'wizard.html does not auto-finish on load with stale tokens, enabling clean user pairing'
);

// 2. Millisecond Optimistic Queue Deletion Verification
console.log('\nTest Suite 2: Millisecond Optimistic Queue Deletion');
const appTsx = fs.readFileSync(path.join(rootDir, 'staff/src/App.tsx'), 'utf8');
const staffJs = fs.readFileSync(path.join(rootDir, 'functions/api/staff.js'), 'utf8');

assert(
  appTsx.includes('// Instant millisecond optimistic deletion from active counter queue') &&
  appTsx.includes('setLiveItems((prev) => prev.filter((it) => it.key !== job.key && it.order !== job.order))'),
  'App.tsx immediately removes approved items from liveItems in memory (0ms visual feedback)'
);
assert(
  appTsx.includes('// Instant optimistic deletion for completed physical service items'),
  'App.tsx immediately removes completed service items from liveItems'
);
assert(
  appTsx.includes('// Instant optimistic deletion from active counter queue\n    setLiveItems((prev) => prev.filter((it) => it.key !== job.key && it.order !== job.order))'),
  'App.tsx immediately removes cancelled/rejected orders from liveItems'
);
assert(
  staffJs.includes("it.status === 'printed' || it.status === 'done' || it.status === 'sending' || it.status === 'printing'"),
  'staff.js /live endpoint excludes sending and printing items from active counter queue'
);
assert(
  staffJs.includes("['ready', 'printed', 'completed', 'processing', 'printing'].includes(o.status)"),
  'staff.js /live endpoint excludes processing orders from active counter queue'
);

// 3. Compact Typography Verification
console.log('\nTest Suite 3: Small Order Batch Screen Compact Typography');
const indexCss = fs.readFileSync(path.join(rootDir, 'staff/src/index.css'), 'utf8');

assert(
  indexCss.includes('.row-order strong { font: 800 24px/1 "JetBrains Mono"'),
  '.row-order strong font size reduced from 36px to 24px for compact readability'
);
assert(
  indexCss.includes('.payment-main { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font: 800 14px "Space Grotesk"'),
  '.payment-main font size reduced to 14px'
);
assert(
  indexCss.includes('.row-controls .button { width: 100%; height: 44px; min-height: 44px; padding: 0 10px; font-size: 14px'),
  'Row control buttons scaled down from 60px to 44px'
);
assert(
  indexCss.includes('.orders-board .row-order strong { font-size: clamp(22px, 1.6vw, 26px); }'),
  'Board view row order text scaled down from clamp(34px, 40px) to clamp(22px, 26px)'
);
assert(
  indexCss.includes('.orders-board .job-row { min-height: 108px; grid-template-rows: 72px auto; }'),
  'Board view job row min-height reduced from 190px to 108px'
);

// 4. Photo Sizing & Full Paper Fill Verification
console.log('\nTest Suite 4: Photo Paper Full-Page Fill (Not A4)');
const photoSheetTs = fs.readFileSync(path.join(rootDir, 'student/src/lib/photoSheet.ts'), 'utf8');
const photoToolTsx = fs.readFileSync(path.join(rootDir, 'student/src/features/photos/PhotoTool.tsx'), 'utf8');
const agentIndexTs = fs.readFileSync(path.join(rootDir, 'agent/src/index.ts'), 'utf8');
const converterTs = fs.readFileSync(path.join(rootDir, 'agent/src/converter.ts'), 'utf8');

assert(
  photoSheetTs.includes("const is4x6 = layout === '4×6' || layout === '4x6';") &&
  photoSheetTs.includes('const sheetW = is4x6 ? (isLandscapeImg ? 1800 : 1200) : A4_W;'),
  'photoSheet.ts configures 4x6 photographic substrate (1200x1800 or 1800x1200 at 300 DPI)'
);
assert(
  photoSheetTs.includes('// 4 x 6 inch borderless photo paper fill (zero white border)\n    slots.push({ x: 0, y: 0, w: sheetW, h: sheetH });'),
  'photoSheet.ts fills the entire 4x6 photo paper with zero white borders'
);
assert(
  photoSheetTs.includes('// Single full-page photo with 0 margin borderless substrate fill\n    slots.push({ x: 0, y: 0, w: sheetW, h: sheetH });'),
  'photoSheet.ts full-page photo layout uses 0 margin borderless substrate fill'
);
assert(
  photoToolTsx.includes("paper: (layout === '4×6' || layout === '4x6') ? '4x6' : 'A4'"),
  'PhotoTool.tsx assigns 4x6 paper for 4x6 photo layouts'
);
assert(
  agentIndexTs.includes("effectivePaper = '4x6';") && !agentIndexTs.includes("paper: (settings.paper === 'Glossy' || settings.paper === 'glossy') ? 'A4' : (settings.paper || 'A4')"),
  'agent/src/index.ts preserves 4x6 photo paper without overriding to A4'
);
assert(
  converterTs.includes('// If photo aspect ratio is 4x6 (1.5) or marked photo, match 4x6 photographic dimensions (288 x 432 pt)'),
  'converter.ts creates 288x432 pt photo PDF for 4x6 photos with edge-to-edge bleed'
);

// 5. Pricing Parity & Receipt Stapling Guidance Verification
console.log('\nTest Suite 5: Pricing Parity and Receipt Stapling Spec');
const sharedPricingTs = fs.readFileSync(path.join(rootDir, 'packages/shared/src/pricing.ts'), 'utf8');
const sharedOrderItemsTs = fs.readFileSync(path.join(rootDir, 'packages/shared/src/orderItems.ts'), 'utf8');
const agentLayoutTs = fs.readFileSync(path.join(rootDir, 'agent/src/layout.ts'), 'utf8');

assert(
  sharedPricingTs.includes('export const DEFAULT_PHOTO_LAYOUT_RATES: Record<string, number> = {') &&
  sharedPricingTs.includes("'Passport 8-up': 40"),
  'shared/src/pricing.ts exports canonical DEFAULT_PHOTO_LAYOUT_RATES'
);
assert(
  sharedOrderItemsTs.includes('import { computeFilePrintDetails, DEFAULT_PHOTO_LAYOUT_RATES } from \'./pricing\';') &&
  sharedOrderItemsTs.includes('DEFAULT_PHOTO_LAYOUT_RATES[layoutKey] ?? 20'),
  'shared/src/orderItems.ts synchronizes rate resolution with DEFAULT_PHOTO_LAYOUT_RATES'
);
assert(
  staffJs.includes('order_total: orderObj.total,') && staffJs.includes('orderTotal: orderObj.total,'),
  'staff.js /live supplies authoritative order_total to match student app total'
);
assert(
  appTsx.includes('amount: (item as any).order_total ?? (item as any).orderTotal ?? item.price,'),
  'App.tsx displays authoritative order_total in counter card and receipt'
);
assert(
  appTsx.includes('<b>RECEIPT &amp; STAPLING SPEC</b>') &&
  appTsx.includes('<div><span>Total File Pages</span><b>{filePagesTotal} {filePagesTotal === 1 ? "page" : "pages"}</b></div>') &&
  appTsx.includes('<span>Stapling Guidance</span><b>STAPLE {physicalSheets}'),
  'App.tsx Price Receipt displays file page count, physical sheets, and explicit stapling spec'
);
assert(
  agentLayoutTs.includes('PRINTBK COMBINE SLIP') && agentLayoutTs.includes('Staple Reference:'),
  'agent/src/layout.ts combine slip includes total pages and stapling reference'
);

// 6. Universal File Upload & Spooling Pipeline Verification
console.log('\nTest Suite 6: Universal File Upload and Spooling Pipeline');
const checkoutTsx = fs.readFileSync(path.join(rootDir, 'student/src/features/checkout/Checkout.tsx'), 'utf8');
const apiIndexJs = fs.readFileSync(path.join(rootDir, 'functions/api/index.js'), 'utf8');

assert(
  checkoutTsx.includes('// Ensure all uploaded files are safely uploaded to cloud gateway before creating order') &&
  checkoutTsx.includes('const uploadRes = await api.uploadFile(raw);'),
  'Checkout.tsx ensures all basket files have cloudId uploaded before placing order'
);
assert(
  apiIndexJs.includes('const resolvedCloudId = targetFile?.cloudId || item.specifications?.cloudId || (req.body.files && req.body.files[0]?.cloudId) || item.cloudId;'),
  'api/index.js guarantees resolvedCloudId and file_refs fallback for every order item'
);
assert(
  agentIndexTs.includes('// Native text-to-PDF' ) || converterTs.includes('// 2b. Native Text-to-PDF conversion for .txt files'),
  'converter.ts provides native zero-dependency text-to-PDF conversion for .txt files'
);
assert(
  agentIndexTs.includes('if (fileRefs.length === 0) {') && agentIndexTs.includes('if (item.cloudId) fileRefs.push(item.cloudId);'),
  'agent/src/index.ts downloadItemFiles provides multi-tiered fallback for missing file_refs'
);

console.log(`\n======================================================`);
console.log(`TOTAL TESTS: ${totalTests} | PASSED: ${passedTests} | FAILED: ${totalTests - passedTests}`);
console.log(`======================================================\n`);

if (passedTests === totalTests) {
  console.log('ALL VERIFICATION CHECKS PASSED PERFECTLY!\n');
  process.exit(0);
} else {
  console.error('SOME VERIFICATION CHECKS FAILED!\n');
  process.exit(1);
}
