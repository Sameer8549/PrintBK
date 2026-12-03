/**
 * Comprehensive Gravitas Verification Suite
 * Verifies:
 * 1. Legacy setup code 9021 is strictly rejected across staff, counter, and agent endpoints (401).
 * 2. Setup code 9022 and PBK-SETUP-9022 succeed (200).
 * 3. GET /staff/counters returns the paired PC (NOT 0).
 * 4. Shop settings & pricing synchronize in real-time.
 * 5. POST /staff/counters/reset-all completely wipes connected devices.
 * 6. Re-pairing creates a fresh active device.
 */

const BASE_URL = process.env.BASE_URL || 'https://printbk-60074625517.development.catalystserverless.in';

async function safeFetch(url, options = {}, retries = 5) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetch(url, options);
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
}

let totalChecks = 0;
let passedChecks = 0;

function assert(condition, message) {
  totalChecks++;
  if (condition) {
    passedChecks++;
    console.log(`  ✅ [PASS] ${message}`);
  } else {
    console.error(`  ❌ [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function run() {
  console.log(`\n======================================================`);
  console.log(`🚀 Starting Gravitas Empirical Verification on:`);
  console.log(`   ${BASE_URL}`);
  console.log(`======================================================\n`);

  console.log('Warming up serverless container...');
  await safeFetch(`${BASE_URL}/server/api/config`).catch(() => {});
  await new Promise(r => setTimeout(r, 1000));

  // ─────────────────────────────────────────────────────────────
  // 1. Verify 9021 rejection across all endpoints
  // ─────────────────────────────────────────────────────────────
  console.log(`1. Testing strict rejection of legacy 9021 setup code...`);

  // Staff pair with 9021
  const staff9021 = await safeFetch(`${BASE_URL}/server/api/staff/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9021', label: 'Legacy PC' })
  });
  const staff9021Body = await staff9021.json().catch(() => ({}));
  assert(staff9021.status === 401, `POST /staff/pair with 9021 returned 401 Unauthorized (got ${staff9021.status})`);
  assert(staff9021Body.error && staff9021Body.error.includes('9021'), `Error message mentions 9021 retired: "${staff9021Body.error}"`);

  // Counter pair with 9021
  const counter9021 = await safeFetch(`${BASE_URL}/server/api/counter/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9021', label: 'Legacy Counter' })
  });
  const counter9021Body = await counter9021.json().catch(() => ({}));
  assert(counter9021.status === 401, `POST /counter/pair with 9021 returned 401 Unauthorized (got ${counter9021.status})`);
  assert(counter9021Body.error && counter9021Body.error.includes('9021'), `Counter error mentions 9021 retired: "${counter9021Body.error}"`);

  // Agent pair with 9021
  const agent9021 = await safeFetch(`${BASE_URL}/server/api/agent/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9021', label: 'Legacy Agent' })
  });
  const agent9021Body = await agent9021.json().catch(() => ({}));
  assert(agent9021.status === 401, `POST /agent/pair with 9021 returned 401 Unauthorized (got ${agent9021.status})`);

  // Direct auth header with 9021
  const auth9021 = await safeFetch(`${BASE_URL}/server/api/staff/counters`, {
    headers: { 'X-Staff-Device-Token': 'PBK-SETUP-9021' }
  });
  assert(auth9021.status === 401, `Direct auth with PBK-SETUP-9021 rejected with 401 Unauthorized (got ${auth9021.status})`);

  // ─────────────────────────────────────────────────────────────
  // 2. Verify 9022 and PBK-SETUP-9022 acceptance
  // ─────────────────────────────────────────────────────────────
  console.log(`\n2. Testing pairing with fresh setup code 9022...`);

  // Pair counter with PBK-SETUP-9022
  const pairRes = await safeFetch(`${BASE_URL}/server/api/counter/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9022', label: 'Counter Station 1 (Main PC)' })
  });
  const pairData = await pairRes.json();
  assert(pairRes.status === 200 && pairData.ok, `POST /counter/pair with PBK-SETUP-9022 returned 200 OK`);
  assert(Boolean(pairData.counterId), `Received counterId: ${pairData.counterId}`);
  assert(Boolean(pairData.staffCredentials?.token), `Received staff credentials token`);
  assert(Boolean(pairData.agentCredentials?.token), `Received agent credentials token`);

  const activeStaffToken = pairData.staffCredentials.token;
  const activeAgentToken = pairData.agentCredentials.token;

  // Also verify pairing with short '9022'
  const shortPairRes = await safeFetch(`${BASE_URL}/server/api/staff/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: '9022', label: 'Counter Station 2 (Short Code)' })
  });
  const shortPairData = await shortPairRes.json();
  assert(shortPairRes.status === 200 && shortPairData.ok, `POST /staff/pair with short code "9022" returned 200 OK`);

  // ─────────────────────────────────────────────────────────────
  // 3. Verify Paired PCs Tab Listing (Must NOT be 0)
  // ─────────────────────────────────────────────────────────────
  console.log(`\n3. Testing GET /staff/counters (Paired PCs Tab)...`);

  const countersRes = await safeFetch(`${BASE_URL}/server/api/staff/counters`, {
    headers: { 'X-Staff-Device-Token': activeStaffToken }
  });
  const countersData = await countersRes.json();
  assert(countersRes.status === 200 && countersData.ok, `GET /staff/counters returned 200 OK`);
  assert(Array.isArray(countersData.counters), `counters is an array`);
  assert(countersData.counters.length >= 2, `Found ${countersData.counters.length} registered workstations (NOT 0!)`);
  
  const foundMainPc = countersData.counters.find(c => c.label.includes('Counter Station 1') || c.id === pairData.counterId);
  assert(Boolean(foundMainPc), `Main workstation found in Paired PCs list with label: "${foundMainPc?.label}"`);
  assert(!foundMainPc?.revoked, `Main workstation status is ACTIVE (revoked === false)`);

  // ─────────────────────────────────────────────────────────────
  // 4. Test Live Real-Time Synchronization (Shop & Student App)
  // ─────────────────────────────────────────────────────────────
  console.log(`\n4. Testing Real-time synchronization between Staff/Counter and Student app...`);

  // A. Toggle shop to CLOSED
  const closeRes = await safeFetch(`${BASE_URL}/server/api/staff/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Staff-Device-Token': activeStaffToken
    },
    body: JSON.stringify({ open: false, closeReason: 'Restocking Paper' })
  });
  assert(closeRes.status === 200, `Staff closed shop (status 200)`);

  // Student checks shop status immediately via /config
  const studentShop1 = await (await safeFetch(`${BASE_URL}/server/api/config`)).json();
  assert(studentShop1.open === false, `Student app immediately receives shop open === false`);

  // B. Update prices and reopen shop
  const updatePricesRes = await safeFetch(`${BASE_URL}/server/api/staff/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Staff-Device-Token': activeStaffToken
    },
    body: JSON.stringify({
      open: true,
      rates: {
        bw: 2.00,
        colour: 9.00
      }
    })
  });
  assert(updatePricesRes.status === 200, `Staff updated rates and reopened shop (status 200)`);

  // Student checks shop immediately
  const studentShop2 = await (await safeFetch(`${BASE_URL}/server/api/config`)).json();
  assert(studentShop2.open === true, `Student app immediately sees shop OPEN`);
  assert(studentShop2.rates?.bw === 2.00, `Student app sees updated B&W rate: ₹${studentShop2.rates?.bw}`);
  assert(studentShop2.rates?.colour === 9.00, `Student app sees updated Colour rate: ₹${studentShop2.rates?.colour}`);

  // Restore standard rates (1.50 / 8.00)
  await safeFetch(`${BASE_URL}/server/api/staff/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Staff-Device-Token': activeStaffToken
    },
    body: JSON.stringify({
      open: true,
      rates: {
        bw: 1.50,
        colour: 8.00
      }
    })
  });

  // ─────────────────────────────────────────────────────────────
  // 5. Test "Clear All Connected PCs" Action
  // ─────────────────────────────────────────────────────────────
  console.log(`\n5. Testing "Clear All Connected PCs" (/staff/counters/reset-all)...`);

  const resetRes = await safeFetch(`${BASE_URL}/server/api/staff/counters/reset-all`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Staff-Device-Token': activeStaffToken
    }
  });
  const resetData = await resetRes.json();
  assert(resetRes.status === 200 && resetData.ok, `POST /staff/counters/reset-all returned 200 OK`);
  console.log(`   Deleted: staff_devices=${resetData.deletedStaffDevices}, agent_devices=${resetData.deletedAgentDevices}`);

  // Verify counters list is now 0
  const afterResetRes = await safeFetch(`${BASE_URL}/server/api/staff/counters`, {
    headers: { 'X-Staff-Device-Token': 'PBK-SETUP-9022' }
  });
  const afterResetData = await afterResetRes.json();
  assert(afterResetData.counters.length === 0, `Paired PCs list is now completely empty (0 workstations)`);

  // ─────────────────────────────────────────────────────────────
  // 6. Test Fresh Re-Pairing with 9022
  // ─────────────────────────────────────────────────────────────
  console.log(`\n6. Testing fresh pairing after reset...`);

  const rePairRes = await safeFetch(`${BASE_URL}/server/api/counter/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'PBK-SETUP-9022', label: 'Primary Counter Workstation' })
  });
  const rePairData = await rePairRes.json();
  assert(rePairRes.status === 200 && rePairData.ok, `Fresh re-pair with PBK-SETUP-9022 succeeded (200 OK)`);

  // Verify it appears in Paired PCs tab
  const finalCountersRes = await safeFetch(`${BASE_URL}/server/api/staff/counters`, {
    headers: { 'X-Staff-Device-Token': rePairData.staffCredentials.token }
  });
  const finalCountersData = await finalCountersRes.json();
  assert(finalCountersData.counters.length === 1, `Paired PCs tab now shows exactly 1 freshly connected workstation`);
  assert(finalCountersData.counters[0].label.includes('Primary Counter Workstation'), `Workstation label matches: "${finalCountersData.counters[0].label}"`);

  console.log(`\n======================================================`);
  console.log(`🎉 ALL ${passedChecks}/${totalChecks} VERIFICATION CHECKS PASSED!`);
  console.log(`======================================================\n`);
}

run().catch((err) => {
  console.error('\n❌ Verification Failed:', err);
  process.exit(1);
});
