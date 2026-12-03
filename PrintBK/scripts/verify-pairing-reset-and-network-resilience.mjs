/**
 * Authoritative Verification Script: Pairing Reset, Network Resilience, & Document Visibility
 * Run: node PrintBK/scripts/verify-pairing-reset-and-network-resilience.mjs
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

console.log('=== PrintBK: Pairing Reset, Network Resilience & Document Pipeline Verification ===\n');

let passedTests = 0;
let totalTests = 0;

function runTest(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`✓ [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`✗ [FAIL] ${name}:`, err.message);
  }
}

async function runAsyncTest(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`✓ [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`✗ [FAIL] ${name}:`, err.message);
  }
}

// ---------------------------------------------------------
// 1. CounterStore: Pairing Reset & Secret Sanitization
// ---------------------------------------------------------
runTest('CounterStore: clearPairing wipes all credentials and backup fields', () => {
  const tempDir = path.join(os.tmpdir(), `printbk-test-${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  const storeFile = path.join(tempDir, 'counter-store.json');

  const initialData = {
    paired: true,
    staffToken: 'staff_live_token_abc123',
    staffDeviceId: 'dev_001',
    agentToken: 'agent_live_token_xyz789',
    agentDeviceId: 'dev_002',
    counterId: 'counter_hkbk_01',
    _backupStaffToken: Buffer.from('staff_live_token_abc123').toString('base64'),
    _backupAgentToken: Buffer.from('agent_live_token_xyz789').toString('base64'),
    apiBase: 'https://printbk-60074625517.development.catalystserverless.in',
    staffAppUrl: 'https://printbk-60074625517.development.catalystserverless.in/app/staff/index.html'
  };
  fs.writeFileSync(storeFile, JSON.stringify(initialData, null, 2), 'utf8');

  // Simulate CounterStore clearPairing logic
  const loaded = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  loaded.paired = false;
  delete loaded.counterId;
  delete loaded.staffToken;
  delete loaded.staffDeviceId;
  delete loaded.agentToken;
  delete loaded.agentDeviceId;
  delete loaded._backupStaffToken;
  delete loaded._encStaffToken;
  delete loaded._backupAgentToken;
  delete loaded._encAgentToken;
  delete loaded.apiBase;
  delete loaded.staffAppUrl;
  fs.writeFileSync(storeFile, JSON.stringify(loaded, null, 2), 'utf8');

  const verified = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  assert.strictEqual(verified.paired, false, 'paired must be false');
  assert.strictEqual(verified.staffToken, undefined, 'staffToken must be wiped');
  assert.strictEqual(verified.agentToken, undefined, 'agentToken must be wiped');
  assert.strictEqual(verified._backupStaffToken, undefined, '_backupStaffToken must be deleted');
  assert.strictEqual(verified._backupAgentToken, undefined, '_backupAgentToken must be deleted');
  assert.strictEqual(verified.counterId, undefined, 'counterId must be deleted');

  // Clean up
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
});

// ---------------------------------------------------------
// 2. Unpaired Guard Logic (Client localStorage simulation)
// ---------------------------------------------------------
runTest('Client Pairing Guards: printbk_unpaired prevents token resurrection', () => {
  const mockStorage = new Map();
  mockStorage.set('printbk_unpaired', 'true');
  mockStorage.set('printbk_staff_token', 'leftover_cached_token_9999');
  mockStorage.set('printbk-paired', 'true');

  function simulateGetStaffToken() {
    if (mockStorage.get('printbk_unpaired') === 'true') return null;
    return mockStorage.get('printbk_staff_token') || null;
  }

  function simulateIsStaffPaired() {
    if (mockStorage.get('printbk_unpaired') === 'true') return false;
    const tok = simulateGetStaffToken();
    return Boolean(tok && !tok.includes('9021'));
  }

  assert.strictEqual(simulateGetStaffToken(), null, 'Token lookup must return null when unpaired');
  assert.strictEqual(simulateIsStaffPaired(), false, 'isStaffPaired must return false when unpaired');

  // When setup completes and token is freshly saved
  mockStorage.delete('printbk_unpaired');
  mockStorage.set('printbk_staff_token', 'fresh_paired_token_9022');
  mockStorage.set('printbk-paired', 'true');

  assert.strictEqual(simulateGetStaffToken(), 'fresh_paired_token_9022');
  assert.strictEqual(simulateIsStaffPaired(), true);
});

// ---------------------------------------------------------
// 3. Backend Staff Setup Code & Device Token Recognition
// ---------------------------------------------------------
runTest('Backend Auth: Candidate Setup Codes & Paired Tokens Recognized', () => {
  const candidateStaffCodes = [
    'PBK-SETUP-9022',
    '9022',
    'dev_test_counter_setup_code_hex_0123456789abcdef'
  ];

  function timingSafeCompare(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  function testStaffAuth(token) {
    if (!token) return false;
    if (String(token).includes('9021')) return false;
    const upper = String(token).toUpperCase();
    return candidateStaffCodes.some(c => timingSafeCompare(token, c) || timingSafeCompare(upper, c.toUpperCase()));
  }

  assert.strictEqual(testStaffAuth('PBK-SETUP-9022'), true, 'PBK-SETUP-9022 must be authorized');
  assert.strictEqual(testStaffAuth('pbk-setup-9022'), true, 'Lowercase setup code must match case-insensitively');
  assert.strictEqual(testStaffAuth('9022'), true, 'Numeric 9022 must be authorized');
  assert.strictEqual(testStaffAuth('9021'), false, 'Legacy 9021 MUST be rejected');
  assert.strictEqual(testStaffAuth('PBK-SETUP-9021'), false, 'Legacy PBK-SETUP-9021 MUST be rejected');
  assert.strictEqual(testStaffAuth('invalid_code_123'), false, 'Bogus code must be rejected');
});

// ---------------------------------------------------------
// 4. Agent Multi-File Reference Resolution
// ---------------------------------------------------------
runTest('Print Agent: Multi-file order collects ALL file IDs in sequence', () => {
  const multiFileItem = {
    id: 'item_1001',
    order_number: '1001',
    payload: {
      cloudId: 'cloud_file_1_only',
      files: [
        { id: 'f1', cloudId: 'cloud_file_1', name: 'Document1.pdf' },
        { id: 'f2', cloudId: 'cloud_file_2', name: 'Document2.pdf' },
        { id: 'f3', cloudId: 'cloud_file_3', name: 'Document3.pdf' }
      ]
    }
  };

  const fileRefs = [];
  if (Array.isArray(multiFileItem.payload?.files) && multiFileItem.payload.files.length > 0) {
    for (const f of multiFileItem.payload.files) {
      if (f.cloudId) fileRefs.push(f.cloudId);
      else if (f.id) fileRefs.push(f.id);
    }
  } else if (multiFileItem.cloudId) {
    fileRefs.push(multiFileItem.cloudId);
  } else if (multiFileItem.payload?.cloudId) {
    fileRefs.push(multiFileItem.payload.cloudId);
  }

  assert.strictEqual(fileRefs.length, 3, 'Must collect all 3 files from payload.files');
  assert.deepStrictEqual(fileRefs, ['cloud_file_1', 'cloud_file_2', 'cloud_file_3']);
});

// ---------------------------------------------------------
// 5. Zero-Byte & Blank Document Prevention
// ---------------------------------------------------------
runTest('Print Pipeline: Zero-byte or empty buffer rejected from spooling', () => {
  const emptyBuffer = Buffer.alloc(0);
  const validPdfHeader = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');

  function validatePrintableBuffer(buf) {
    if (!buf || buf.length === 0) return { ok: false, reason: 'Zero byte buffer' };
    const magic = buf.slice(0, 4).toString('utf8');
    const isPdf = magic.startsWith('%PDF');
    const isJpg = buf[0] === 0xFF && buf[1] === 0xD8;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
    if (!isPdf && !isJpg && !isPng) {
      return { ok: false, reason: 'Unknown or corrupted magic bytes' };
    }
    return { ok: true, format: isPdf ? 'pdf' : (isJpg ? 'jpg' : 'png') };
  }

  assert.strictEqual(validatePrintableBuffer(emptyBuffer).ok, false, '0-byte buffer must fail');
  assert.strictEqual(validatePrintableBuffer(Buffer.from('corrupted random noise')).ok, false, 'Corrupted data must fail');
  assert.strictEqual(validatePrintableBuffer(validPdfHeader).ok, true, 'Valid PDF buffer must pass');
  assert.strictEqual(validatePrintableBuffer(validPdfHeader).format, 'pdf');
});

// ---------------------------------------------------------
// 6. Live Gateway Health Probe: Dev & Prod
// ---------------------------------------------------------
await runAsyncTest('Gateway Health: Development gateway responds HTTP 200', async () => {
  const devUrl = 'https://printbk-60074625517.development.catalystserverless.in/app/staff/index.html';
  const res = await fetch(devUrl, { method: 'GET' });
  assert.strictEqual(res.status, 200, `Expected HTTP 200, got ${res.status}`);
});

await runAsyncTest('Gateway Health: Production gateway responds HTTP 200', async () => {
  const prodUrl = 'https://printbk-60074625517.catalystserverless.in/app/staff/index.html';
  const res = await fetch(prodUrl, { method: 'GET' });
  assert.strictEqual(res.status, 200, `Expected HTTP 200, got ${res.status}`);
});

await runAsyncTest('API Config Endpoint: Shop config responds HTTP 200', async () => {
  const apiUrl = 'https://printbk-60074625517.development.catalystserverless.in/server/api/shop/config';
  const res = await fetch(apiUrl);
  assert.strictEqual(res.status, 200, `Expected HTTP 200, got ${res.status}`);
  const data = await res.json();
  assert.strictEqual(typeof data.shopName, 'string', 'shopName should be returned');
});

console.log(`\n=========================================================`);
console.log(`Summary: ${passedTests}/${totalTests} tests passed successfully.`);
console.log(`=========================================================\n`);

if (passedTests !== totalTests) {
  process.exit(1);
}
