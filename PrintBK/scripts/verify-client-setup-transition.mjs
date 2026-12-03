import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const staffRequire = createRequire(path.join(rootDir, 'staff', 'package.json'));
const { chromium } = staffRequire('@playwright/test');

const BASE_URL = 'https://printbk-60074625517.development.catalystserverless.in';
const STAFF_URL = `${BASE_URL}/app/staff/index.html`;

async function run() {
  console.log('🧪 Starting Empirical Verification: Zero Stale Token & Clean Setup Screen Flow...\n');
  let passed = 0;
  let total = 0;

  function assert(condition, message) {
    total++;
    if (condition) {
      console.log(`  ✅ [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${message}`);
      throw new Error(`Assertion failed: ${message}`);
    }
  }

  // ── TEST 1: API Level Invalidation of Legacy 9021 & Expired Tokens ──
  console.log('--- TEST 1: Backend API Rejection of Legacy & Expired Tokens ---');
  
  // 1a. Legacy 9021 Token
  const res9021 = await fetch(`${BASE_URL}/server/api/staff/queue`, {
    headers: { 'X-Staff-Device-Token': 'token_9021_old_workstation' }
  });
  const data9021 = await res9021.json().catch(() => ({}));
  assert(res9021.status === 401, `Legacy 9021 token returns 401 (got ${res9021.status})`);
  assert(String(data9021.error).includes('9021') || String(data9021.error).includes('retired'), `Error message clearly flags 9021 retired: "${data9021.error}"`);

  // 1b. Expired / Non-Existent Token
  const resExpired = await fetch(`${BASE_URL}/server/api/staff/queue`, {
    headers: { 'X-Staff-Device-Token': 'expired_token_random_12345678' }
  });
  const dataExpired = await resExpired.json().catch(() => ({}));
  assert(resExpired.status === 401, `Expired token returns 401 (got ${resExpired.status})`);
  assert(String(dataExpired.error).includes('Invalid or expired'), `Error indicates invalid/expired credentials: "${dataExpired.error}"`);

  // 1c. Pairing Attempt with Legacy 9021 Code
  const resPair9021 = await fetch(`${BASE_URL}/server/api/staff/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: '9021', label: 'Test Terminal' })
  });
  const dataPair9021 = await resPair9021.json().catch(() => ({}));
  assert(resPair9021.status === 401, `Pairing with 9021 returns 401 (got ${resPair9021.status})`);
  assert(String(dataPair9021.error).includes('9021 has been retired'), `Pairing error flags 9021 retired: "${dataPair9021.error}"`);

  // 1d. Counter Pairing with Legacy 9021 Code
  const resCounterPair9021 = await fetch(`${BASE_URL}/server/api/counter/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9021', label: 'Test Counter' })
  });
  const dataCounterPair9021 = await resCounterPair9021.json().catch(() => ({}));
  assert(resCounterPair9021.status === 401, `Counter pairing with 9021 returns 401 (got ${resCounterPair9021.status})`);

  // ── TEST 2: Pairing with New Code 9022 / PBK-SETUP-9022 ──
  console.log('\n--- TEST 2: Valid Pairing with Setup Code 9022 ---');

  const resPair9022 = await fetch(`${BASE_URL}/server/api/counter/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9022', label: 'E2E Verification Counter PC' })
  });
  const dataPair9022 = await resPair9022.json().catch(() => ({}));
  assert(resPair9022.status === 200 && dataPair9022.ok === true, `Counter pairing succeeds with PBK-SETUP-9022`);
  assert(Boolean(dataPair9022.staffCredentials?.token), `Counter pairing returned valid staff device token`);
  assert(Boolean(dataPair9022.agentCredentials?.token), `Counter pairing returned valid agent token`);

  const activeStaffToken = dataPair9022.staffCredentials.token;
  const resQueue = await fetch(`${BASE_URL}/server/api/staff/live`, {
    headers: { 'X-Staff-Device-Token': activeStaffToken }
  });
  assert(resQueue.status === 200, `Live feed fetch with active 9022-paired token returns 200 OK (got ${resQueue.status})`);

  // ── TEST 3: Headless Chrome UI Transition Flow ──
  console.log('\n--- TEST 3: Browser UI Handling of Stale Token & Redirect to Setup Flow ---');

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  try {
    const page = await context.newPage();
    page.on('console', msg => console.log('  [Browser Console]:', msg.type(), msg.text()));
    page.on('pageerror', err => console.log('  [Browser PageError]:', err.message));

    // Step 3a: Seed expired / legacy 9021 token into localStorage
    console.log('  -> Simulating client opening with expired/legacy token in localStorage...');
    await page.goto(STAFF_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.evaluate(() => {
      localStorage.setItem('printbk_staff_token', 'device_token_9021_expired_legacy');
      localStorage.setItem('printbk-paired', 'true');
    });

    // Step 3b: Reload page with the bad token
    console.log('  -> Reloading page to trigger 401 auto-purge and setup screen presentation...');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);

    const snapshot = await page.evaluate(() => ({
      pairedFlag: localStorage.getItem('printbk-paired'),
      staffToken: localStorage.getItem('printbk_staff_token'),
      bodyText: document.body.innerText.slice(0, 300),
      html: document.body.innerHTML.slice(0, 300)
    }));
    console.log('  [Snapshot after reload]:', JSON.stringify(snapshot, null, 2));

    // Wait for the app to detect 401, purge credentials, and render Setup/Download screen
    await page.waitForFunction(() => {
      const isUnpaired = localStorage.getItem('printbk-paired') !== 'true' || !localStorage.getItem('printbk_staff_token');
      const text = document.body.innerText || '';
      return isUnpaired && (text.includes('STATION RELEASE HUB') || text.includes('Pair this browser') || text.includes('Connect this PC'));
    }, { timeout: 15000 });

    const purgedToken = await page.evaluate(() => localStorage.getItem('printbk_staff_token'));
    const isPairedFlag = await page.evaluate(() => localStorage.getItem('printbk-paired'));
    assert(!purgedToken, `Stale token was completely purged from localStorage (got "${purgedToken}")`);
    assert(isPairedFlag !== 'true', `printbk-paired flag was cleared (got "${isPairedFlag}")`);

    // Step 3c: Verify that Setup Screen is visible and NOT stuck on an expired dashboard
    const setupCardVisible = await page.evaluate(() => {
      const text = document.body.innerText;
      return text.includes('STATION RELEASE HUB') || text.includes('Pair this browser') || text.includes('Connect this PC to your shop');
    });
    assert(setupCardVisible, `UI correctly redirected to Setup screen instead of remaining on expired dashboard`);

    // Step 3d: Open Pairing form on DownloadPage
    console.log('  -> Opening browser pairing form on DownloadPage...');
    const pairBrowserBtn = page.locator('text=Pair this browser').first();
    await pairBrowserBtn.click();
    await page.waitForSelector('#owner-setup-code', { timeout: 10000 });

    // Step 3e: Enter setup code 9022 into the input
    console.log('  -> Entering setup code 9022 in browser pairing input...');
    await page.fill('#owner-setup-code', '9022');
    const submitBtn = page.locator('button[type="submit"]:has-text("PAIR THIS BROWSER")');
    await submitBtn.click();
    console.log('  -> Submitted pairing form with 9022...');

    // Step 3f: Verify main shop dashboard is open and paired!
    await page.waitForFunction(() => {
      const text = document.body.innerText;
      return text.includes('Orders') || document.querySelector('.app-shell');
    }, { timeout: 15000 });

    const newPairedToken = await page.evaluate(() => localStorage.getItem('printbk_staff_token'));
    assert(Boolean(newPairedToken && !newPairedToken.includes('9021')), `New valid staff token saved in localStorage: ${newPairedToken?.slice(0, 16)}...`);
    console.log('  ✅ Counter successfully paired with 9022 and opened live operational dashboard!');

  } finally {
    await browser.close();
  }

  console.log(`\n🎉 Verification Completed: ${passed}/${total} checks passed with 100% success!`);
}

run().catch((err) => {
  console.error('\n❌ Verification Failed with Error:', err);
  process.exit(1);
});
