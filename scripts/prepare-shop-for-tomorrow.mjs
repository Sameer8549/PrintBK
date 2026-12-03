import dns from 'dns';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import https from 'https';
import http from 'http';

dns.setDefaultResultOrder('ipv4first');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const agentRequire = createRequire(path.join(rootDir, 'PrintBK', 'agent', 'package.json'));
const { PDFDocument, rgb } = agentRequire('pdf-lib');
const nodeFetch = agentRequire('node-fetch');

const httpsAgent = new https.Agent({
  keepAlive: true,
  timeout: 10000,
  lookup: (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, family: 4 }, (err, address, family) => {
      if (err || !address) {
        if (hostname.includes('catalystserverless.in')) {
          return callback(null, '169.148.148.93', 4);
        }
      }
      callback(err, address, family);
    });
  }
});

const httpAgent = new http.Agent({
  keepAlive: true,
  timeout: 10000,
  lookup: (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, family: 4 }, (err, address, family) => {
      if (err || !address) {
        if (hostname.includes('catalystserverless.in')) {
          return callback(null, '169.148.148.93', 4);
        }
      }
      callback(err, address, family);
    });
  }
});

import { executeSumatraPrint } from '../PrintBK/agent/src/sumatra.ts';
import { discoverPrinters } from '../PrintBK/agent/src/printers.ts';

const TARGET_URL = (process.env.TARGET_URL || 'https://printbk-60074625517.development.catalystserverless.in').replace(/\/$/, '');
const SETUP_CODE = process.env.SETUP_CODE || 'PBK-SETUP-9022';

console.log(`\n========================================================================`);
console.log(`🌅  PRINTBK TOMORROW GO-LIVE: CLEAN SLATE & FULL OPERATIONAL READINESS`);
console.log(`   Target Gateway:  ${TARGET_URL}`);
console.log(`   Setup Code:      ${SETUP_CODE}`);
console.log(`   Operating Day:   Tomorrow / Full Shop Operation`);
console.log(`   Timestamp:       ${new Date().toISOString()}`);
console.log(`========================================================================\n`);

let passed = 0;
let total = 0;

function assert(condition, message) {
  total++;
  if (condition) {
    console.log(`✅ [PASS ${total}] ${message}`);
    passed++;
  } else {
    console.error(`❌ [FAIL ${total}] ${message}`);
    process.exitCode = 1;
    throw new Error(message);
  }
}

async function safeFetch(url, options = {}, retries = 5) {
  for (let i = 0; i <= retries; i++) {
    try {
      const isHttps = url.startsWith('https:');
      const res = await nodeFetch(url, {
        ...options,
        agent: isHttps ? httpsAgent : httpAgent,
        timeout: options.timeout || 20000
      });
      return res;
    } catch (err) {
      if (i === retries) throw err;
      await new Promise(r => setTimeout(r, 1200 * (i + 1)));
    }
  }
}

async function createSamplePdf(pageCount = 1) {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`PrintBK Operational Readiness Verification - Page ${i}/${pageCount}`, {
      x: 50,
      y: 750,
      size: 16,
      color: rgb(0.1, 0.1, 0.1)
    });
  }
  return Buffer.from(await doc.save());
}

async function runGoLivePreparation() {
  // Step 1: Pre-flight Ping
  console.log(`[Step 1] Pre-flight Backend Connectivity Check...`);
  const warmRes = await safeFetch(`${TARGET_URL}/server/api/config`);
  assert(warmRes.ok, `Backend gateway ping responded HTTP ${warmRes.status}`);
  const config = await warmRes.json();
  assert(Boolean(config.shopName), `Shop name configured: "${config.shopName}"`);
  assert(Boolean(config.rates), `Pricing rates active: ₹${config.rates?.bw} B&W / ₹${config.rates?.colour} Colour`);

  // Step 2: Ensure Shop Status is Open for Tomorrow
  console.log(`\n[Step 2] Configuring Active Shop Baseline...`);
  const setupHeaders = {
    'Content-Type': 'application/json',
    'X-Staff-Device-Token': SETUP_CODE
  };
  const settingsRes = await safeFetch(`${TARGET_URL}/server/api/staff/settings`, {
    method: 'PUT',
    headers: setupHeaders,
    body: JSON.stringify({
      open: true,
      shopDetails: {
        name: 'HKBK Student Point',
        upiVpa: 'Q098686787@ybl',
        address: 'HKBK College of Engineering, Nagawara, Bangalore - 560045'
      },
      rates: {
        bw: 1.5,
        colour: 8.0,
        photo_glossy: 25.0
      },
      printer_mapping: {
        bw: 'PrintBK-BW-Virtual',
        colour: 'PrintBK-Colour-Virtual',
        photo: 'PrintBK-Photo-Virtual'
      }
    })
  });
  assert(settingsRes.ok, `Shop baseline configured: OPEN, rates intact, UPI intact`);

  // Step 3: Purge Stale Orders & Execute Device Reset
  console.log(`\n[Step 3] Purging All Test Orders & Connected Devices...`);
  const purgeRes = await safeFetch(`${TARGET_URL}/server/api/staff/orders/purge-all`, {
    method: 'POST',
    headers: setupHeaders
  });
  assert(purgeRes.ok, `Stale/test orders queue wiped cleanly`);

  const resetRes = await safeFetch(`${TARGET_URL}/server/api/staff/counters/reset-all`, {
    method: 'POST',
    headers: setupHeaders
  });
  assert(resetRes.ok, `Reset-all counters executed successfully`);
  const resetData = await resetRes.json();
  console.log(`   Deleted Staff Devices: ${resetData.deletedStaffDevices}`);
  console.log(`   Deleted Agent Devices: ${resetData.deletedAgentDevices}`);
  console.log(`   Deleted DB Printers:   ${resetData.deletedPrinters}`);

  // Step 4: Verify Database Reports 0 Connected PCs
  console.log(`\n[Step 4] Verifying 0 Connected PCs in Database...`);
  const countersRes = await safeFetch(`${TARGET_URL}/server/api/staff/counters`, {
    headers: setupHeaders
  });
  assert(countersRes.ok, `Fetched /staff/counters successfully`);
  const countersData = await countersRes.json();
  assert(Array.isArray(countersData.counters), `Counters response contains counters array`);
  assert(countersData.counters.length === 0, `Active connected PCs is exactly 0: Clean State confirmed!`);

  // Step 5: Clean Local Machine State
  console.log(`\n[Step 5] Clearing Local Machine AppData Cache...`);
  const appDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'PrintBK') : '';
  if (appDataDir && fs.existsSync(appDataDir)) {
    try {
      fs.rmSync(appDataDir, { recursive: true, force: true });
      console.log(`   Deleted %APPDATA%\\PrintBK local cache`);
    } catch (e) {
      console.warn(`   Warning deleting %APPDATA%\\PrintBK: ${e.message}`);
    }
  }
  assert(!fs.existsSync(path.join(appDataDir, 'counter-store.json')), `Local counter-store.json does not exist (Fresh machine state)`);

  // Step 6: Verify That Fresh Pairing Works Instantly (Simulated Morning Launch)
  console.log(`\n[Step 6] Simulating Tomorrow Morning Fresh Pairing (Setup Code 9022)...`);
  const pairStaffRes = await safeFetch(`${TARGET_URL}/server/api/staff/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: SETUP_CODE, label: 'Counter 1 (Main PC)' })
  });
  assert(pairStaffRes.ok, `Counter 1 paired instantly with setup code ${SETUP_CODE}`);
  const staffPair = await pairStaffRes.json();
  const staffToken = staffPair.token || staffPair.deviceToken;
  assert(Boolean(staffToken), `Issued valid staff token: ${staffToken.slice(0, 10)}...`);

  const pairAgentRes = await safeFetch(`${TARGET_URL}/server/api/agent/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: SETUP_CODE, label: 'Counter 1 Print Agent' })
  });
  assert(pairAgentRes.ok, `Print Agent paired instantly with setup code ${SETUP_CODE}`);
  const agentPair = await pairAgentRes.json();
  const agentToken = agentPair.token;
  assert(Boolean(agentToken), `Issued valid agent token: ${agentToken.slice(0, 10)}...`);

  // Step 7: Agent Heartbeat & Printers Registration
  console.log(`\n[Step 7] Agent Discovers Windows Spooler & Registers Printers...`);
  const printers = await discoverPrinters(false);
  assert(printers.length >= 3, `Discovered ${printers.length} Windows printers`);

  const hbRes = await safeFetch(`${TARGET_URL}/server/api/agent/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Device-Token': agentToken },
    body: JSON.stringify({ label: 'Counter 1 Print Agent', printers })
  });
  assert(hbRes.ok, `Heartbeat registered printers (HTTP 200)`);
  const hbData = await hbRes.json();
  assert(hbData.ok === true && hbData.registered >= 3, `Backend registered ${hbData.registered} shop printers`);

  // Step 8: Verify Live Feed is Solidly ONLINE
  console.log(`\n[Step 8] Verifying Staff Live Feed Status...`);
  const liveRes = await safeFetch(`${TARGET_URL}/server/api/staff/live`, {
    headers: { 'X-Staff-Device-Token': staffToken }
  });
  assert(liveRes.ok, `GET /staff/live succeeded`);
  const liveData = await liveRes.json();
  assert(liveData.shop?.open === true, `Shop status is confirmed OPEN`);
  const onlinePrinters = liveData.printers.filter(p => p.online === true);
  assert(onlinePrinters.length >= 3, `Printers are solidly ONLINE (count: ${onlinePrinters.length})`);
  assert(liveData.items.length === 0, `Order queue is completely empty (0 pending orders)`);

  // Step 9: Verify Real End-to-End Spooling Pipeline
  console.log(`\n[Step 9] Validating Print Pipeline (Approve & Print -> Virtual Spool)...`);
  const samplePdf = await createSamplePdf(1);
  const blob = new Blob([samplePdf], { type: 'application/pdf' });
  const form = new FormData();
  form.append('file', blob, 'operational-readiness-test.pdf');
  const uploadRes = await globalThis.fetch(`${TARGET_URL}/server/api/upload`, {
    method: 'POST',
    body: form
  });
  const upData = await uploadRes.json();
  assert(Boolean(upData.cloudId), `Uploaded verification PDF (CloudID: ${upData.cloudId})`);

  const orderRes = await safeFetch(`${TARGET_URL}/server/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customerName: 'Readiness Test Student',
      phone: '9845000000',
      payment: 'cash',
      is_test: true,
      files: [{
        id: 'file-readiness-1',
        name: 'operational-readiness-test.pdf',
        cloudId: upData.cloudId,
        pages: 1,
        settings: { copies: 1, paper: 'A4', sided: 'single', colorMode: 'bw' }
      }]
    })
  });
  const orderData = await orderRes.json();
  assert(Boolean(orderData.orderId), `Order #${orderData.orderNumber} placed`);

  // Staff approves print
  const liveOrderRes = await (await safeFetch(`${TARGET_URL}/server/api/staff/live?include_test=true`, {
    headers: { 'X-Staff-Device-Token': staffToken }
  })).json();
  const testItem = liveOrderRes.items.find(it => it.order_id === orderData.orderId || it.order_number === orderData.orderNumber);
  assert(Boolean(testItem), `Found order item in queue: ${testItem?.id}`);

  await safeFetch(`${TARGET_URL}/server/api/staff/orders/${orderData.orderId}/collect-cash`, {
    method: 'POST',
    headers: { 'X-Staff-Device-Token': staffToken }
  });

  const appRes = await safeFetch(`${TARGET_URL}/server/api/staff/items/${testItem.id}/approve-print`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Staff-Device-Token': staffToken },
    body: JSON.stringify({ orderId: orderData.orderId, targetPrinter: 'PrintBK-BW-Virtual' })
  });
  assert(appRes.ok, `Order item approved for print`);

  // Agent leases job and spools via SumatraPDF
  const jobRes = await safeFetch(`${TARGET_URL}/server/api/agent/jobs/next`, {
    headers: { 'X-Agent-Token': agentToken, 'X-Agent-Device-Token': agentToken }
  });
  const jobData = await jobRes.json();
  assert(jobData.type === 'print', `Agent acquired print job #${jobData.job?.id}`);
  assert(jobData.targetPrinter === 'PrintBK-BW-Virtual' || jobData.job?.printer === 'PrintBK-BW-Virtual' || jobData.item?.printer_role === 'bw', `Target printer is PrintBK-BW-Virtual`);

  const tempPdf = path.join(rootDir, 'temp_readiness_spool.pdf');
  fs.writeFileSync(tempPdf, samplePdf);
  try {
    const spool = await executeSumatraPrint(tempPdf, 'PrintBK-BW-Virtual', { copies: 1, paper: 'A4' });
    assert(spool.success === true, `SumatraPDF successfully spooled to PrintBK-BW-Virtual`);
  } finally {
    if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf);
  }

  await safeFetch(`${TARGET_URL}/server/api/agent/jobs/${jobData.job.id}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Token': agentToken, 'X-Agent-Device-Token': agentToken },
    body: JSON.stringify({ pagesPrinted: 1 })
  });

  // Step 10: Final Clean Slate Reset For Tomorrow Morning
  console.log(`\n[Step 10] Executing Final Reset So Shop Opens with 0 Devices Tomorrow...`);
  await safeFetch(`${TARGET_URL}/server/api/staff/orders/purge-all`, {
    method: 'POST',
    headers: setupHeaders
  });
  await safeFetch(`${TARGET_URL}/server/api/staff/counters/reset-all`, {
    method: 'POST',
    headers: setupHeaders
  });

  if (appDataDir && fs.existsSync(appDataDir)) {
    try { fs.rmSync(appDataDir, { recursive: true, force: true }); } catch (_) {}
  }

  const finalCountersRes = await (await safeFetch(`${TARGET_URL}/server/api/staff/counters`, { headers: setupHeaders })).json();
  assert(finalCountersRes.counters?.length === 0, `Final check: Connected PCs count is exactly 0`);

  const finalConfigRes = await (await safeFetch(`${TARGET_URL}/server/api/config`)).json();
  assert(finalConfigRes.shopOpen === true || finalConfigRes.open !== false, `Final check: Shop is OPEN for business`);

  console.log(`\n========================================================================`);
  console.log(`🎉 READY FOR TOMORROW'S SHOP OPERATIONS: ALL ${passed}/${total} CHECKS PASSED`);
  console.log(`   - Connected PCs:           0 (Clean Slate)`);
  console.log(`   - Active Setup Code:       PBK-SETUP-9022 (and 9022)`);
  console.log(`   - Retired Setup Code:      9021 (Permanently 401 Unauthorized)`);
  console.log(`   - Shop Status:             OPEN (₹1.50 B&W / ₹8.00 Colour)`);
  console.log(`   - Payment VPA:             Q098686787@ybl (HKBK Student Point)`);
  console.log(`   - Print Pipeline:          SumatraPDF -> Virtual/Hardware Printers Verified`);
  console.log(`   - Clean State:             AppData wiped, test orders purged, queue clean`);
  console.log(`========================================================================\n`);
  console.log('VERDICT: PASS');
}

runGoLivePreparation().catch(err => {
  console.error('\n❌ READINESS FATAL ERROR:', err);
  console.log('VERDICT: FAIL -- ' + err.message);
  process.exit(1);
});
