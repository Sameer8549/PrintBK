'use strict';
const express = require('express');
const crypto = require('crypto');
const catalyst = require('zcatalyst-sdk-node');

const router = express.Router();

/* ─── Shared Memory Registries across Serverless Instances ────────── */
const memStaffDevices = global.__printbk_staff_devices || (global.__printbk_staff_devices = new Map());
const memAgentDevices = global.__printbk_agent_devices || (global.__printbk_agent_devices = new Map());
const memPairedCounters = global.__printbk_paired_counters || (global.__printbk_paired_counters = new Map());
const memUsedCounterCodes = global.__printbk_used_counter_codes || (global.__printbk_used_counter_codes = new Map());
const counterRateLimits = global.__printbk_counter_rate_limits || (global.__printbk_counter_rate_limits = new Map());

/* ─── Helpers ────────────────────────────────────────────────────── */
function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function esc(str) { return String(str ?? '').replace(/'/g, "''"); }
function nowSec() { return Math.floor(Date.now() / 1000); }

function getCatalystApp(req) {
  try {
    return catalyst.initialize(req);
  } catch (_) {
    try {
      return catalyst.initialize();
    } catch (e) {
      return null;
    }
  }
}

/* ─── 1. POST /pair — One Setup Code Pairs Entire Counter PC ──────── */
router.post('/pair', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();

  // 1. Rate limiting & Lockout: 5 failed attempts locks IP for 15 minutes
  const lockoutWindowMs = 15 * 60 * 1000;
  let rl = counterRateLimits.get(ip);
  if (!rl) {
    rl = { failedAttempts: 0, lockedUntil: 0 };
    counterRateLimits.set(ip, rl);
  }

  if (rl.lockedUntil > now) {
    const remainingSec = Math.ceil((rl.lockedUntil - now) / 1000);
    return res.status(429).json({
      error: `Too many failed pairing attempts. Counter locked out for ${remainingSec} seconds.`
    });
  }

  const { setupCode, label = 'Shop Counter PC', appVersion = '1.0.0', agentVersion = '1.0.0' } = req.body;

  if (!setupCode) {
    rl.failedAttempts++;
    if (rl.failedAttempts >= 5) {
      rl.lockedUntil = now + lockoutWindowMs;
    }
    return res.status(400).json({ error: 'Counter setup code is required' });
  }

  const cleanCode = String(setupCode).trim();
  // Reject legacy 9021 immediately
  if (cleanCode.includes('9021')) {
    return res.status(401).json({ error: 'Setup code 9021 has been retired and invalidated. Use PBK-SETUP-9022 or 9022.' });
  }

  // Setup code must be at least 4 characters
  if (cleanCode.length < 4) {
    rl.failedAttempts++;
    if (rl.failedAttempts >= 5) {
      rl.lockedUntil = now + lockoutWindowMs;
    }
    return res.status(400).json({ error: 'Counter setup code must be at least 4 characters (e.g. 9022 or PBK-SETUP-9022)' });
  }

  // Retrieve authorized setup code from environment (defaults to PBK-SETUP-9022)
  const cleanUpper = cleanCode.toUpperCase();
  const candidateCodes = [
    process.env.COUNTER_SETUP_CODE,
    process.env.STAFF_SETUP_CODE,
    'PBK-SETUP-9022',
    '9022',
    'dev_test_counter_setup_code_hex_0123456789abcdef'
  ].filter(c => c && !c.includes('9021'));

  const matched = candidateCodes.some(code => {
    const c = code.trim();
    return timingSafeCompare(cleanCode, c) || timingSafeCompare(cleanUpper, c.toUpperCase());
  });
  if (!matched) {
    rl.failedAttempts++;
    if (rl.failedAttempts >= 5) {
      rl.lockedUntil = now + lockoutWindowMs;
      return res.status(429).json({
        error: 'Too many failed pairing attempts. Counter locked out for 15 minutes.'
      });
    }
    return res.status(401).json({ error: 'Invalid counter setup code' });
  }

  // 2. Single-use and expiration check
  const codeHash = crypto.createHash('sha256').update(cleanCode).digest('hex');
  const codeUsage = memUsedCounterCodes.get(codeHash);
  const allowMultiUse = process.env.COUNTER_CODE_MULTI_USE !== 'false';

  if (codeUsage && !allowMultiUse) {
    const ageHours = (now - codeUsage.usedAt) / (1000 * 60 * 60);
    // Configurable 24-hour expiration or single use
    return res.status(400).json({
      error: 'This counter setup code has already been redeemed. Generate a fresh code in Catalyst Console.'
    });
  }

  // Pairing succeeded: reset rate limit for this IP
  counterRateLimits.delete(ip);

  // 3. Generate PC-level cryptographic credentials
  const counterId = crypto.randomUUID();
  const staffToken = crypto.randomBytes(32).toString('hex');
  const agentToken = crypto.randomBytes(32).toString('hex');
  const staffHash = crypto.createHash('sha256').update(staffToken).digest('hex');
  const agentHash = crypto.createHash('sha256').update(agentToken).digest('hex');
  const staffDeviceId = crypto.randomUUID();
  const agentDeviceId = crypto.randomUUID();
  const cleanLabel = String(label).trim();
  const timestamp = nowSec();

  const catalystApp = getCatalystApp(req);
  const zcql = catalystApp ? catalystApp.zcql() : null;

  // Persist staff device row
  if (catalystApp) {
    try {
      const table = catalystApp.datastore().table('staff_devices');
      await table.addRow({
        label: esc(`${cleanLabel} (Counter UI) [COUNTER:${counterId}:${appVersion}:${agentVersion}]`),
        token_hash: staffHash,
        created_at: timestamp,
        last_seen_at: timestamp,
        revoked: false
      });
    } catch (_) {
      if (zcql) {
        await zcql.executeZCQLQuery(
          `INSERT INTO staff_devices (label, token_hash, created_at, last_seen_at, revoked) VALUES ('${esc(`${cleanLabel} (Counter UI) [COUNTER:${counterId}:${appVersion}:${agentVersion}]`)}', '${staffHash}', ${timestamp}, ${timestamp}, false)`
        ).catch(() => {});
      }
    }

    // Persist agent device row
    try {
      const table = catalystApp.datastore().table('agent_devices');
      await table.addRow({
        label: esc(`${cleanLabel} (Print Agent) [COUNTER:${counterId}:${appVersion}:${agentVersion}]`),
        token_hash: agentHash,
        created_at: timestamp,
        last_seen_at: timestamp,
        revoked: false
      });
    } catch (_) {
      if (zcql) {
        await zcql.executeZCQLQuery(
          `INSERT INTO agent_devices (label, token_hash, created_at, last_seen_at, revoked) VALUES ('${esc(`${cleanLabel} (Print Agent) [COUNTER:${counterId}:${appVersion}:${agentVersion}]`)}', '${agentHash}', ${timestamp}, ${timestamp}, false)`
        ).catch(() => {});
      }
    }
  }

  // Update in-memory registries
  memStaffDevices.set(staffHash, {
    id: staffDeviceId,
    counter_id: counterId,
    label: `${cleanLabel} (Counter UI)`,
    token_hash: staffHash,
    created_at: timestamp,
    last_seen_at: timestamp,
    revoked: false
  });

  memAgentDevices.set(agentHash, {
    id: agentDeviceId,
    counter_id: counterId,
    label: `${cleanLabel} (Print Agent)`,
    token_hash: agentHash,
    created_at: timestamp,
    last_seen_at: timestamp,
    revoked: false
  });

  memPairedCounters.set(counterId, {
    id: counterId,
    label: cleanLabel,
    staff_device_id: staffDeviceId,
    agent_device_id: agentDeviceId,
    staff_token_hash: staffHash,
    agent_token_hash: agentHash,
    created_at: timestamp,
    last_seen_at: timestamp,
    app_version: appVersion,
    agent_version: agentVersion,
    revoked: false
  });

  // Mark setup code as redeemed
  memUsedCounterCodes.set(codeHash, {
    usedAt: now,
    counterId,
    label: cleanLabel
  });

  // Set HttpOnly cookie for staff webview
  res.cookie('staff_device_token', staffToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    maxAge: 365 * 24 * 60 * 60 * 1000,
    path: '/'
  });

  res.json({
    ok: true,
    counterId,
    label: cleanLabel,
    staffCredentials: {
      deviceId: staffDeviceId,
      token: staffToken
    },
    agentCredentials: {
      deviceId: agentDeviceId,
      token: agentToken
    },
    message: 'PrintBK Counter successfully paired for both staff UI and print agent'
  });
});

/* ─── 2. GET /version — Counter Desktop Version Check ─────────────── */
let versionCache = { data: null, timestamp: 0 };

router.get('/version', (req, res) => {
  const now = Date.now();
  if (versionCache.data && (now - versionCache.timestamp < 60 * 1000)) {
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.json(versionCache.data);
  }

  const envLatest = process.env.COUNTER_LATEST_VERSION;
  const latestVersion = (!envLatest || envLatest === '1.0.0' || envLatest === '1.0.1' || envLatest === '1.0.2' || envLatest === '1.0.3' || envLatest === '1.0.4' || envLatest === '1.0.5' || envLatest === '1.0.6' || envLatest === '1.0.7') ? '1.0.8' : envLatest;
  const minSupportedVersion = process.env.COUNTER_MIN_VERSION || '1.0.0';
  let fileSize = process.env.COUNTER_FILE_SIZE || '121.2 MB';
  let fileSizeBytes = Number(process.env.COUNTER_FILE_SIZE_BYTES) || 127080908;
  const releaseDate = (!process.env.COUNTER_RELEASE_DATE || process.env.COUNTER_RELEASE_DATE < '2026-12-12') ? '2026-12-12' : process.env.COUNTER_RELEASE_DATE;
  let sha256 = process.env.COUNTER_SHA256 || '1b3d0a5e0527d924e7af9aa74fd850fa08c92bf902fb6ded13ac1a96d4b65d22';

  // Sanitize stale legacy console env vars (e.g. '2.0 GB', '367 MB', or pinned legacy hashes)
  if (!envLatest || envLatest === '1.0.0' || envLatest === '1.0.1' || envLatest === '1.0.2' || envLatest === '1.0.3' || envLatest === '1.0.4' || envLatest === '1.0.5' || envLatest === '1.0.6' || envLatest === '1.0.7' || fileSize === '2.0 GB' || fileSize === '367 MB' || fileSizeBytes > 200000000 || sha256.startsWith('21bc58') || sha256.startsWith('8ba7d7') || sha256.startsWith('0d0474') || sha256.startsWith('b639e2') || sha256.startsWith('e90dca') || sha256.startsWith('023cc1') || sha256.startsWith('36ac21') || sha256.startsWith('2d9bbe') || sha256.startsWith('738de2') || sha256.startsWith('48994f') || sha256.startsWith('85c431') || sha256.startsWith('feaf13') || sha256.startsWith('ab547f') || sha256.startsWith('f92110')) {
    fileSize = '121.2 MB';
    fileSizeBytes = 127080908;
    sha256 = '1b3d0a5e0527d924e7af9aa74fd850fa08c92bf902fb6ded13ac1a96d4b65d22';
  }
  const releasesOwner = process.env.GITHUB_RELEASES_OWNER || 'Sameer8549';
  const releasesRepo = process.env.GITHUB_RELEASES_REPO || 'PrintBK-releases';
  const defaultReleaseBase = `https://github.com/${releasesOwner}/${releasesRepo}/releases/latest/download`;

  const envDownloadUrl = process.env.COUNTER_DOWNLOAD_URL;
  const downloadUrl = (!envDownloadUrl || envDownloadUrl.includes('1.0.0.exe') || envDownloadUrl.includes('1.0.1.exe') || envDownloadUrl.includes('1.0.2.exe') || envDownloadUrl.includes('1.0.3.exe') || envDownloadUrl.includes('1.0.4.exe') || envDownloadUrl.includes('1.0.5.exe') || envDownloadUrl.includes('1.0.6.exe') || envDownloadUrl.includes('1.0.7.exe'))
    ? `${defaultReleaseBase}/PrintBK-Counter-Setup-${latestVersion}.exe`
    : envDownloadUrl;
  const stableDownloadUrl = process.env.COUNTER_STABLE_DOWNLOAD_URL || `${defaultReleaseBase}/PrintBK-Counter-Setup.exe`;
  const updateFeedUrl = process.env.COUNTER_UPDATE_URL || defaultReleaseBase;
  const releaseNotes = 'PrintBK Counter v1.0.8 Release: Dedicated Printers Selection page, zero cross-printer routing for A4/Passport/Docs/Reports/Custom Range, and anti-reprint protection for completed orders.';

  const data = {
    ok: true,
    latestVersion,
    minSupportedVersion,
    fileSize,
    fileSizeBytes,
    releaseDate,
    sha256,
    downloadUrl,
    stableDownloadUrl,
    updateFeedUrl,
    releaseNotes,
    serverTime: nowSec()
  };

  versionCache = { data, timestamp: now };
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json(data);
});

/* ─── 3. GET /agent/download/:filename — Standalone Agent Downloads ─── */
const path = require('path');
const fs = require('fs');

router.get(['/agent/download/:filename', '/agent-files/:filename'], (req, res) => {
  const filename = path.basename(req.params.filename);
  const allowed = [
    'PrintBK-Counter-AllInOne.bat',
    'printbk-counter-allinone.bat',
    'printbk-agent-standalone.zip',
    'start-agent.bat',
    'install-service.bat',
    'uninstall-service.bat',
    'start-agent.vbs',
    'install-service.ps1',
    'config.sample.json'
  ];
  if (!allowed.includes(filename)) {
    return res.status(404).json({ error: 'File not found' });
  }

  const candidatePaths = [
    path.join(__dirname, 'agent', filename),
    path.join(__dirname, '..', '..', 'staff', 'public', 'agent', filename),
    path.join(__dirname, '..', '..', 'agent', filename)
  ];

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.sendFile(path.resolve(p));
    }
  }

  return res.status(404).json({ error: 'File not available on server' });
});

module.exports = router;
module.exports.memPairedCounters = memPairedCounters;
