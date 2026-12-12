'use strict';
const express = require('express');
const crypto = require('crypto');
const catalyst = require('zcatalyst-sdk-node');

const router = express.Router();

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

// In-memory fallback stores for test harness outside Catalyst
const memAgentDevices = global.__printbk_agent_devices || (global.__printbk_agent_devices = new Map());
const memPairedCounters = global.__printbk_paired_counters || (global.__printbk_paired_counters = new Map());
const memPrinters = global.__printbk_printers || (global.__printbk_printers = new Map());
const memOrders = global.__printbk_orders || (global.__printbk_orders = new Map());
const memOrderItems = global.__printbk_order_items || (global.__printbk_order_items = new Map());
const memPrintJobs = global.__printbk_jobs || (global.__printbk_jobs = new Map());

function extractCounterIdFromLabel(label) {
  const m = String(label || '').match(/\[COUNTER:([^:\]]+)/);
  return m ? m[1] : '';
}

/* ─── Agent Authentication Middleware ────────────────────────────── */
async function authenticateAgent(req, res, next) {
  const token = req.headers['x-agent-device-token'] ||
                req.headers['x-agent-token'] || 
                req.headers['x-token'] || 
                (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : null);

  if (!token) {
    return res.status(401).json({ error: 'Agent authentication required' });
  }

  // 1. Check against master AGENT_TOKEN env var
  const masterToken = process.env.AGENT_TOKEN;
  if (masterToken && timingSafeCompare(token, masterToken)) {
    req.agentDevice = {
      id: String(req.headers['x-agent-device-id'] || 'master'),
      label: 'Master Print Agent',
      counterId: String(req.headers['x-counter-id'] || '')
    };
    return next();
  }

  // Invalidate any legacy 9021 token immediately
  if (String(token || '').includes('9021')) {
    return res.status(401).json({ error: 'Agent token 9021 is retired and invalidated. Re-pair with setup code 9022.' });
  }

  // 1b. Check if token matches setup code directly
  const candidateAgentCodes = [
    process.env.COUNTER_SETUP_CODE,
    process.env.STAFF_SETUP_CODE,
    process.env.AGENT_SETUP_CODE,
    'PBK-SETUP-9022',
    '9022',
    'dev_test_counter_setup_code_hex_0123456789abcdef'
  ].filter(c => c && !c.includes('9021'));
  const tokenUpper = String(token || '').toUpperCase();
  if (candidateAgentCodes.some(c => timingSafeCompare(token, c) || timingSafeCompare(tokenUpper, c.toUpperCase()))) {
    req.agentDevice = {
      id: String(req.headers['x-agent-device-id'] || 'setup-pass'),
      label: 'Counter Agent PC',
      counterId: String(req.headers['x-counter-id'] || '')
    };
    return next();
  }

  // 2. Check cached verified agent token in memory (saves ZCQL queries and Catalyst costs)
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = nowSec();
  const cachedDev = memAgentDevices.get(tokenHash);
  if (cachedDev && (now - (cachedDev.cachedAt || 0) < 300)) {
    if (cachedDev.revoked === true || String(cachedDev.revoked) === 'true') {
      return res.status(403).json({ error: 'Agent device credential has been revoked' });
    }
    // Throttle last_seen_at updates to at most once every 900s (15m) to save ZCQL writes
    if (now - (cachedDev.last_seen_at || 0) > 900) {
      cachedDev.last_seen_at = now;
      const catalystApp = getCatalystApp(req);
      const zcql = catalystApp ? catalystApp.zcql() : null;
      if (zcql) {
        zcql.executeZCQLQuery(
          `UPDATE agent_devices SET last_seen_at = ${now} WHERE token_hash = '${esc(tokenHash)}'`
        ).catch(() => {});
      }
    }
    const resolvedCounterId = String(cachedDev.counter_id || extractCounterIdFromLabel(cachedDev.label) || req.headers['x-counter-id'] || '');
    req.agentDevice = {
      id: String(cachedDev.id || tokenHash.slice(0, 8)),
      label: cachedDev.label || 'Shop PC Print Agent',
      counterId: resolvedCounterId,
      paired_staff_device_id: cachedDev.paired_staff_device_id || memPairedCounters.get(resolvedCounterId)?.staff_device_id || ''
    };
    return next();
  }

  const catalystApp = getCatalystApp(req);
  const zcql = catalystApp ? catalystApp.zcql() : null;

  if (zcql) {
    try {
      const rows = await zcql.executeZCQLQuery(
        `SELECT ROWID, label, revoked FROM agent_devices WHERE token_hash = '${esc(tokenHash)}' LIMIT 1`
      );
      if (rows && rows.length > 0) {
        const dev = rows[0].agent_devices;
        const isRevoked = dev.revoked === true || String(dev.revoked) === 'true';
        const resolvedCounterId = extractCounterIdFromLabel(dev.label) || String(req.headers['x-counter-id'] || '');
        const pairedCounter = resolvedCounterId ? memPairedCounters.get(resolvedCounterId) : null;
        memAgentDevices.set(tokenHash, {
          id: String(dev.ROWID || tokenHash.slice(0, 8)),
          counter_id: resolvedCounterId,
          paired_staff_device_id: pairedCounter?.staff_device_id || '',
          label: dev.label || 'Shop PC Print Agent',
          revoked: isRevoked,
          cachedAt: now,
          last_seen_at: now
        });

        if (isRevoked) {
          return res.status(403).json({ error: 'Agent device credential has been revoked' });
        }
        // Throttled update of last seen
        zcql.executeZCQLQuery(
          `UPDATE agent_devices SET last_seen_at = ${now} WHERE token_hash = '${esc(tokenHash)}'`
        ).catch(() => {});

        req.agentDevice = {
          id: String(dev.ROWID || tokenHash.slice(0, 8)),
          label: dev.label || 'Shop PC Print Agent',
          counterId: resolvedCounterId,
          paired_staff_device_id: pairedCounter?.staff_device_id || ''
        };
        return next();
      }
    } catch (_) {}
  }

  // Memory fallback
  const memDev = memAgentDevices.get(tokenHash);
  if (memDev) {
    if (memDev.revoked) {
      return res.status(403).json({ error: 'Agent device credential has been revoked' });
    }
    memDev.last_seen_at = nowSec();
    const resolvedCounterId = String(memDev.counter_id || extractCounterIdFromLabel(memDev.label) || req.headers['x-counter-id'] || '');
    req.agentDevice = {
      id: memDev.id,
      label: memDev.label,
      counterId: resolvedCounterId,
      paired_staff_device_id: memDev.paired_staff_device_id || memPairedCounters.get(resolvedCounterId)?.staff_device_id || ''
    };
    return next();
  }

  return res.status(401).json({ error: 'Invalid agent credential' });
}

/* ─── 1. PAIRING ENDPOINT (Public with Setup Code) ────────────────── */
router.post('/pair', async (req, res) => {
  const { setupCode, label } = req.body;
  if (!setupCode) {
    return res.status(400).json({ error: 'Setup code is required' });
  }

  const cleanSetup = String(setupCode || '').trim();
  if (cleanSetup.includes('9021')) {
    return res.status(401).json({ error: 'Setup code 9021 has been retired and invalidated. Use PBK-SETUP-9022 or 9022.' });
  }

  const candidateCodes = [
    process.env.AGENT_SETUP_CODE,
    process.env.STAFF_SETUP_CODE,
    process.env.COUNTER_SETUP_CODE,
    'PBK-SETUP-9022',
    '9022',
    process.env.AGENT_TOKEN
  ].filter(c => c && !c.includes('9021'));

  const matched = candidateCodes.some(code => timingSafeCompare(cleanSetup, code.trim()) || timingSafeCompare(cleanSetup.toUpperCase(), code.trim().toUpperCase()));
  if (!matched) {
    return res.status(401).json({ error: 'Invalid agent setup code' });
  }

  const deviceId = crypto.randomUUID();
  const deviceToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
  const deviceLabel = (label || 'Shop PC Print Agent').trim();
  const now = nowSec();

  const catalystApp = getCatalystApp(req);
  const zcql = catalystApp ? catalystApp.zcql() : null;

  if (catalystApp) {
    try {
      const table = catalystApp.datastore().table('agent_devices');
      await table.addRow({
        label: esc(deviceLabel),
        token_hash: tokenHash,
        created_at: now,
        last_seen_at: now,
        revoked: false
      });
    } catch (err) {
      if (zcql) {
        await zcql.executeZCQLQuery(
          `INSERT INTO agent_devices (label, token_hash, created_at, last_seen_at, revoked) VALUES ('${esc(deviceLabel)}', '${tokenHash}', ${now}, ${now}, false)`
        ).catch(() => {});
      }
    }
  }
    memAgentDevices.set(tokenHash, {
      id: deviceId,
      label: deviceLabel,
      token_hash: tokenHash,
      created_at: now,
      last_seen_at: now,
      revoked: false
    });

  res.json({
    ok: true,
    deviceId,
    label: deviceLabel,
    token: deviceToken,
    message: 'Print agent paired successfully'
  });
});

/* ─── Authenticated Agent Endpoints ───────────────────────────────── */
router.use(authenticateAgent);

/* ─── 2. HEARTBEAT & PRINTER SPOOLER DISCOVERY ────────────────────── */
router.post(['/heartbeat', '/printers/register'], async (req, res) => {
  try {
    const { label, printers, deviceId, counterId, staffDeviceId } = req.body;
    const now = nowSec();
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const resolvedCounterId = String(req.agentDevice?.counterId || counterId || req.headers['x-counter-id'] || '').trim();
    const agentOwnerId = String(req.agentDevice?.id || deviceId || req.agentDevice?.token_hash || label || 'default').trim();
    const resolvedStaffId = String(staffDeviceId || req.agentDevice?.paired_staff_device_id || (resolvedCounterId ? memPairedCounters.get(resolvedCounterId)?.staff_device_id : '') || '').trim();
    const agentAltIds = [
      resolvedStaffId,
      resolvedCounterId,
      agentOwnerId,
      String(req.agentDevice?.id || '').trim(),
      String(deviceId || '').trim(),
      String(label || req.agentDevice?.label || '').trim()
    ].filter(Boolean);

    // Track live heartbeat timestamp on agent & paired counter registry
    if (resolvedCounterId) {
      const pc = memPairedCounters.get(resolvedCounterId);
      if (pc) {
        pc.last_seen_at = now;
      } else {
        memPairedCounters.set(resolvedCounterId, {
          id: resolvedCounterId,
          label: String(label || req.agentDevice?.label || 'Counter PC').trim(),
          staff_device_id: resolvedStaffId,
          agent_device_id: agentOwnerId,
          created_at: now,
          last_seen_at: now,
          revoked: false
        });
      }
    }
    const reqToken = req.headers['x-agent-token'] || req.headers['x-agent-device-token'] || '';
    if (reqToken) {
      const th = crypto.createHash('sha256').update(String(reqToken)).digest('hex');
      const mDev = memAgentDevices.get(th);
      if (mDev) mDev.last_seen_at = now;
    }

    // Fetch authoritative shop settings from warm RAM cache first (refreshes from ZCQL at most every 120s unless invalidated)
    let shopSettings = {
      mixed_colour_mode: 'split',
      delete_delay_minutes: 5,
      open: true,
      printer_mapping: {},
      device_printer_mapping: null
    };

    const resolveDeviceMapping = (infoObj) => {
      const byDev = infoObj?.printer_mappings_by_device;
      if (!byDev || typeof byDev !== 'object') return null;
      for (const k of agentAltIds) {
        if (byDev[k] && typeof byDev[k] === 'object') return byDev[k];
      }
      return null;
    };

    const memShop = global.__printbk_shop_settings;
    const memEpochs = global.__printbk_epochs || {};
    if (memShop) {
      const memInfo = typeof memShop.shop_info === 'string' ? JSON.parse(memShop.shop_info || '{}') : (memShop.shop_info || {});
      shopSettings = {
        mixed_colour_mode: memShop.mixed_colour_mode || 'split',
        delete_delay_minutes: Number(memShop.delete_delay_minutes || 5),
        open: memShop.open !== false && String(memShop.open) !== 'false',
        printer_mapping: memInfo.printer_mapping || {},
        device_printer_mapping: resolveDeviceMapping(memInfo)
      };
    }

    const configNeedsDb = !memShop || !memEpochs._loadedConfigAt || (now - memEpochs._loadedConfigAt >= 120);
    if (zcql && configNeedsDb) {
      try {
        const settingsRows = await zcql.executeZCQLQuery(`SELECT mixed_colour_mode, delete_delay_minutes, open, shop_info, updated_at FROM shop_settings WHERE id = 'default' LIMIT 1`);
        if (settingsRows && settingsRows.length > 0) {
          const s = settingsRows[0].shop_settings;
          const sInfo = typeof s.shop_info === 'string' ? JSON.parse(s.shop_info || '{}') : (s.shop_info || {});
          const dbUpdated = Number(s.updated_at || 0);
          const memUpdated = Number(memShop?.updated_at || 0);
          if (!memShop || dbUpdated >= memUpdated) {
            shopSettings = {
              mixed_colour_mode: s.mixed_colour_mode || 'split',
              delete_delay_minutes: Number(s.delete_delay_minutes || 5),
              open: s.open !== false && String(s.open) !== 'false',
              printer_mapping: sInfo.printer_mapping || {},
              device_printer_mapping: resolveDeviceMapping(sInfo)
            };
          }
        }
        memEpochs._loadedConfigAt = now;
      } catch (_) {}
    }

    const pm = shopSettings.device_printer_mapping || shopSettings.printer_mapping || {};
    let printersChanged = false;

    // Process and upsert printers for THIS PC while preserving printers belonging to other connected PCs
    if (Array.isArray(printers)) {
      const reportedNames = new Set(
        printers
          .map(p => String(p?.name || '').trim())
          .filter(Boolean)
      );

      if (reportedNames.size > 0) {
        const otherActiveNames = new Set();
        for (const [k, existing] of memPrinters.entries()) {
          if (existing?.ownerAgentId && existing.ownerAgentId !== agentOwnerId && (now - Number(existing.last_seen || 0) < 7200)) {
            otherActiveNames.add(k);
          }
        }
        // Prune stale in-memory entries owned ONLY by THIS counter PC (never prune other PCs' printers or explicit LAN IP printers)
        for (const [k, existing] of Array.from(memPrinters.entries())) {
          const ownedByThisPc = !existing?.ownerAgentId || existing.ownerAgentId === agentOwnerId;
          if (ownedByThisPc && !reportedNames.has(k) && !otherActiveNames.has(k) && !existing?.ip) {
            memPrinters.delete(k);
            printersChanged = true;
          }
        }
        // Delete ghost/old DB rows ONLY if not owned by any other active PC (preserve LAN IP printers)
        if (zcql) {
          try {
            const dbPrinters = await zcql.executeZCQLQuery(`SELECT id, name FROM printers`);
            const staleIds = [];
            for (const row of (dbPrinters || [])) {
              const pName = String(row?.printers?.name || '').trim();
              if (pName && !reportedNames.has(pName) && !otherActiveNames.has(pName) && !memPrinters.has(pName) && !pName.startsWith('Network Printer')) {
                staleIds.push(row.printers.id);
              }
            }
            if (staleIds.length > 0) {
              for (const sid of staleIds) {
                await zcql.executeZCQLQuery(`DELETE FROM printers WHERE id = '${esc(sid)}'`).catch(() => {});
              }
              printersChanged = true;
            }
          } catch (_) {}
        }
      }

      for (const p of printers) {
        if (!p.name) continue;
        const pName = String(p.name).trim();
        const existingMem = memPrinters.get(pName);
        let pRole = p.role || 'both';
        if (pm.bw && pm.bw === pName) pRole = 'bw';
        else if (pm.colour && pm.colour === pName) pRole = 'colour';
        else if (pm.photo && pm.photo === pName) pRole = 'photo';
        else if (pm.passport_photo && pm.passport_photo === pName) pRole = 'photo';
        else if (pm.bw_small && pm.bw_small === pName) pRole = 'bw';
        else if (pm.colour_small && pm.colour_small === pName) pRole = 'colour';
        else if (existingMem?.role && ['bw', 'bw_small', 'colour', 'colour_small', 'photo', 'passport_photo', 'none'].includes(existingMem.role)) {
          pRole = existingMem.role;
        }

        const pOnline = p.online !== false;
        const pStatus = p.status || (pOnline ? 'ready' : 'offline');
        const pPaper = JSON.stringify(p.paper_info || {});
        const pTray = JSON.stringify(p.tray_info || {});
        const nextSig = `${pRole}|${pOnline}|${pStatus}`;
        const prevSig = existingMem?._sig || '';
        const needsDbSync = !existingMem || prevSig !== nextSig || (now - (existingMem._dbSyncedAt || 0) >= 900);

        if (!existingMem || prevSig !== nextSig) {
          printersChanged = true;
        }

        const existingOwnersByCounter = existingMem?.ownersByCounter ? { ...existingMem.ownersByCounter } : {};
        const existingOwnersByAgent = existingMem?.ownersByAgent ? { ...existingMem.ownersByAgent } : {};
        if (resolvedCounterId) {
          existingOwnersByCounter[resolvedCounterId] = { ownerAgentId: agentOwnerId, online: pOnline, status: pStatus, last_seen: now };
        }
        existingOwnersByAgent[agentOwnerId] = { counterId: resolvedCounterId, online: pOnline, status: pStatus, last_seen: now };

        // Always update in-memory printer store immediately
        memPrinters.set(pName, {
          name: pName,
          role: pRole,
          online: pOnline,
          status: pStatus,
          paper_info: pPaper,
          tray_info: pTray,
          last_seen: now,
          ownerAgentId: agentOwnerId,
          ownerCounterId: resolvedCounterId,
          ownersByCounter: existingOwnersByCounter,
          ownersByAgent: existingOwnersByAgent,
          agentLabel: label || req.agentDevice?.label || '',
          _sig: nextSig,
          _dbSyncedAt: existingMem?._dbSyncedAt || 0
        });

        if (zcql && needsDbSync) {
          try {
            const existing = await zcql.executeZCQLQuery(
              `SELECT id, role FROM printers WHERE name = '${esc(pName)}' LIMIT 1`
            );
            if (existing && existing.length > 0) {
              const pid = existing[0].printers.id;
              const existingDbRole = existing[0].printers.role;
              const isMapped = pm.bw === pName || pm.colour === pName || pm.photo === pName || pm.passport_photo === pName;
              const clearedRoleConflict = existingDbRole && ((existingDbRole === 'bw' && pm.bw && pm.bw !== pName) || (existingDbRole === 'colour' && pm.colour && pm.colour !== pName) || (existingDbRole === 'photo' && pm.photo && pm.photo !== pName));
              const finalRole = isMapped ? pRole : (clearedRoleConflict ? (p.role || 'both') : (existingDbRole || pRole));
              memPrinters.set(pName, {
                name: pName,
                role: finalRole,
                online: pOnline,
                status: pStatus,
                paper_info: pPaper,
                tray_info: pTray,
                last_seen: now,
                ownerAgentId: agentOwnerId,
                ownerCounterId: resolvedCounterId,
                ownersByCounter: existingOwnersByCounter,
                ownersByAgent: existingOwnersByAgent,
                agentLabel: label || req.agentDevice?.label || '',
                _sig: `${finalRole}|${pOnline}|${pStatus}`,
                _dbSyncedAt: now
              });
              await zcql.executeZCQLQuery(
                `UPDATE printers SET role = '${esc(finalRole)}', online = ${pOnline}, status = '${esc(pStatus)}', paper_info = '${esc(pPaper)}', tray_info = '${esc(pTray)}', last_seen = ${now} WHERE id = '${pid}'`
              );
            } else {
              const newId = crypto.randomUUID();
              await zcql.executeZCQLQuery(
                `INSERT INTO printers (id, name, role, online, status, paper_info, tray_info, last_seen) VALUES ('${newId}', '${esc(pName)}', '${esc(pRole)}', ${pOnline}, '${esc(pStatus)}', '${esc(pPaper)}', '${esc(pTray)}', ${now})`
              );
              const cur = memPrinters.get(pName);
              if (cur) cur._dbSyncedAt = now;
            }
          } catch (_) {}
        }
      }
    }

    if (printersChanged && global.__printbk_bumpEpoch) {
      global.__printbk_bumpEpoch('printers');
      if (global.__printbk_invalidateCachedQueue) {
        await global.__printbk_invalidateCachedQueue(catalystApp).catch(() => {});
      }
    }

    res.json({
      ok: true,
      registered: Array.isArray(printers) ? printers.length : 0,
      serverTime: Date.now(),
      shop_settings: shopSettings
    });
  } catch (err) {
    res.status(500).json({ error: 'Heartbeat failed: ' + err.message });
  }
});

/* ─── 3. JOB LOOP: NEXT JOB (PRINT OR EARLY PREPARATION) ─────────── */
router.get(['/jobs/next', '/jobs/poll'], async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    const callerAgentId = String(req.agentDevice?.id || req.headers['x-agent-device-id'] || '').trim();
    const callerCounterId = String(req.agentDevice?.counterId || req.headers['x-counter-id'] || '').trim();
    const callerStaffId = String(req.agentDevice?.paired_staff_device_id || req.headers['x-staff-device-id'] || '').trim();

    // Update caller last_seen_at in paired counter registry cleanly
    if (callerCounterId && memPairedCounters.has(callerCounterId)) {
      memPairedCounters.get(callerCounterId).last_seen_at = now;
    }

    const isCounterOnline = (cid) => {
      if (!cid) return false;
      const pc = memPairedCounters.get(cid);
      if (pc && !pc.revoked && (now - Number(pc.last_seen_at || 0) < 55)) return true;
      for (const p of memPrinters.values()) {
        const oc = p.ownersByCounter?.[cid];
        if (oc && (now - Number(oc.last_seen || 0) < 55)) return true;
        if (p.ownerCounterId === cid && (now - Number(p.last_seen || 0) < 55)) return true;
      }
      return false;
    };

    const callerOwnsPrinter = (printerName) => {
      if (!printerName) return false;
      const p = memPrinters.get(printerName);
      if (!p) return false;
      if (callerCounterId && (p.ownersByCounter?.[callerCounterId] || p.ownerCounterId === callerCounterId)) return true;
      if (callerAgentId && (p.ownersByAgent?.[callerAgentId] || p.ownerAgentId === callerAgentId)) return true;
      return false;
    };

    const jobMatchesCaller = (j) => {
      if (!j) return false;
      if (j.targetCounterId) {
        if (callerCounterId && j.targetCounterId === callerCounterId) return true;
        if (!isCounterOnline(j.targetCounterId) && (now - Number(j.created_at || now) >= 12) && callerOwnsPrinter(j.printer)) {
          return true;
        }
        return false;
      }
      if (j.targetAgentId) {
        if (callerAgentId && j.targetAgentId === callerAgentId) return true;
        return !callerCounterId && !j.printer;
      }
      if (j.targetStaffDeviceId && callerStaffId && j.targetStaffDeviceId === callerStaffId) {
        return true;
      }
      if (j.printer) {
        const p = memPrinters.get(j.printer);
        if (p) {
          if (callerOwnsPrinter(j.printer)) return true;
          const owners = Object.entries(p.ownersByCounter || {});
          const otherOnlineOwner = owners.some(([cid, info]) => cid !== callerCounterId && (now - Number(info?.last_seen || 0) < 90));
          if (otherOnlineOwner || (p.ownerCounterId && p.ownerCounterId !== callerCounterId && (now - Number(p.last_seen || 0) < 90))) {
            return false;
          }
        }
      }
      return true;
    };

    // 0. Auto-Unstick Stale Leases ONLY if the item & order are still genuinely unfinished
    const isItemOrOrderFinished = async (rawItemId) => {
      const targetId = String(rawItemId || '').trim();
      if (!targetId || targetId.startsWith('test-print-') || targetId.startsWith('print-qr-')) {
        return false;
      }
      let it = memOrderItems.get(targetId);
      if (!it && zcql) {
        try {
          const rows = await zcql.executeZCQLQuery(`SELECT id, order_id, status FROM order_items WHERE id = '${esc(targetId)}' LIMIT 1`);
          if (rows && rows.length > 0) {
            it = rows[0].order_items;
            memOrderItems.set(it.id, it);
          }
        } catch (_) {}
      }
      const itStatus = String(it?.status || '').toLowerCase();
      if (it && ['printed', 'done', 'cancelled', 'rejected'].includes(itStatus)) {
        return true;
      }
      const oid = it?.order_id;
      if (oid) {
        let ord = memOrders.get(oid);
        if (!ord && zcql) {
          try {
            const oRows = await zcql.executeZCQLQuery(`SELECT id, status FROM orders WHERE id = '${esc(oid)}' LIMIT 1`);
            if (oRows && oRows.length > 0) {
              ord = oRows[0].orders;
            }
          } catch (_) {}
        }
        const ordStatus = String(ord?.status || '').toLowerCase();
        if (['cancelled', 'rejected'].includes(ordStatus)) {
          return true;
        }
        if (ord && ['ready', 'printed', 'completed', 'done'].includes(ordStatus) && !['sending', 'printing'].includes(itStatus)) {
          return true;
        }
      }
      return false;
    };

    const retireFinishedJob = async (j) => {
      if (!j) return;
      j.status = 'completed';
      j.updated_at = now;
      if (zcql && j.id) {
        await zcql.executeZCQLQuery(
          `UPDATE print_jobs SET status = 'completed', updated_at = ${now} WHERE id = '${esc(j.id)}'`
        ).catch(() => {});
      }
    };

    for (const j of memPrintJobs.values()) {
      const staleAge = now - Number(j.updated_at || j.created_at || 0);
      const isStaleSending = j.status === 'sending' && staleAge >= 45;
      const isStalePrinting = j.status === 'printing' && staleAge >= 180;
      if (isStaleSending || isStalePrinting) {
        const jItemId = j.item_id || j.itemId;
        if (await isItemOrOrderFinished(jItemId)) {
          await retireFinishedJob(j);
          continue;
        }
        const nextAttempt = Number(j.attempt || 1) + 1;
        if (nextAttempt <= 3) {
          j.status = 'queued';
          j.attempt = nextAttempt;
          j.leasedAgentId = null;
          j.leasedCounterId = null;
          j.updated_at = now;
          const it = memOrderItems.get(jItemId);
          if (it && (it.status === 'sending' || it.status === 'printing')) it.status = 'ready_to_print';
        } else {
          j.status = 'failed';
          j.error_code = 'LEASE_TIMEOUT';
          j.error_message = isStalePrinting
            ? 'Print spooler stalled mid-printing and timed out'
            : 'Counter agent did not acknowledge job in time';
          j.updated_at = now;
          const it = memOrderItems.get(jItemId);
          if (it) it.status = 'failed';
        }
        if (global.__printbk_invalidateCachedQueue) {
          global.__printbk_invalidateCachedQueue(catalystApp).catch(() => {});
        }
      }
    }
    for (const it of memOrderItems.values()) {
      if (it.status === 'preparing_active' && (now - Number(it._prepLeasedAt || it.created_at || 0) >= 35)) {
        it.status = 'ready_to_print';
      }
    }

    const epochs = global.__printbk_epochs || { _jobsDirty: true, _lastAgentDbPoll: 0 };

    // 1. Check in-memory queued print jobs FIRST (filtered strictly to jobs belonging to this Counter PC, never leasing finished items)
    let queuedJob = null;
    for (const [id, j] of memPrintJobs) {
      if (j.status === 'queued' && jobMatchesCaller(j)) {
        if (await isItemOrOrderFinished(j.item_id || j.itemId)) {
          await retireFinishedJob(j);
          continue;
        }
        queuedJob = { ...j, id };
        break;
      }
    }

    // Only hit ZCQL for queued print jobs when dirty or multi-container 30s safety refresh elapsed
    const shouldPollDb = zcql && !queuedJob && (epochs._jobsDirty || (now - (epochs._lastAgentDbPoll || 0) >= 30));
    if (shouldPollDb) {
      try {
        const jobRows = await zcql.executeZCQLQuery(
          `SELECT id, item_id, attempt, status, printer, created_at, updated_at FROM print_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 20`
        );
        for (const r of (jobRows || [])) {
          const cand = r.print_jobs;
          const memRec = memPrintJobs.get(cand.id);
          const mergedCand = memRec ? { ...cand, ...memRec } : cand;
          if (mergedCand.status !== 'queued') continue;
          if (await isItemOrOrderFinished(mergedCand.item_id || mergedCand.itemId)) {
            await retireFinishedJob(memRec || mergedCand);
            continue;
          }
          if (jobMatchesCaller(mergedCand)) {
            queuedJob = mergedCand;
            break;
          }
        }
      } catch (_) {}
    }

    if (queuedJob) {
      // Lease atomically to this Counter PC
      if (zcql) {
        try {
          await zcql.executeZCQLQuery(
            `UPDATE print_jobs SET status = 'sending', updated_at = ${now} WHERE id = '${esc(queuedJob.id)}'`
          );
        } catch (_) {}
      }
      const j = memPrintJobs.get(queuedJob.id);
      if (j) {
        j.status = 'sending';
        j.leasedAgentId = callerAgentId;
        j.leasedCounterId = callerCounterId;
        j.updated_at = now;
      } else {
        memPrintJobs.set(queuedJob.id, {
          ...queuedJob,
          status: 'sending',
          leasedAgentId: callerAgentId,
          leasedCounterId: callerCounterId,
          updated_at: now
        });
      }

      // Check special test/qr jobs
      if (queuedJob.item_id.startsWith('test-print-') || queuedJob.item_id.startsWith('print-qr-')) {
        const isQr = queuedJob.item_id.startsWith('print-qr-');
        return res.json({
          type: isQr ? 'print_qr' : 'test_print',
          job: {
            id: queuedJob.id,
            item_id: queuedJob.item_id,
            printer: queuedJob.printer,
            attempt: Number(queuedJob.attempt || 1)
          },
          targetPrinter: queuedJob.printer
        });
      }

      // Fetch linked order item
      let itemRecord = memOrderItems.get(queuedJob.item_id) || memOrderItems.get(queuedJob.itemId);
      if (!itemRecord && zcql) {
        try {
          const itemRows = await zcql.executeZCQLQuery(
            `SELECT id, order_id, kind, status, payload, price, file_refs, printer_role FROM order_items WHERE id = '${esc(queuedJob.item_id)}'`
          );
          if (itemRows && itemRows.length > 0) {
            itemRecord = itemRows[0].order_items;
          }
        } catch (_) {}
      }

      // Fetch order
      let orderRecord = itemRecord ? memOrders.get(itemRecord.order_id) : null;
      if (!orderRecord && itemRecord && zcql) {
        try {
          const orderRows = await zcql.executeZCQLQuery(
            `SELECT id, order_number, pickup_code FROM orders WHERE id = '${esc(itemRecord.order_id)}'`
          );
          if (orderRows && orderRows.length > 0) {
            orderRecord = orderRows[0].orders;
          }
        } catch (_) {}
      }

      const jobPayload = {
        id: queuedJob.id,
        item_id: queuedJob.item_id,
        itemId: queuedJob.item_id,
        printer: queuedJob.printer,
        attempt: Number(queuedJob.attempt || 1),
        forceMainBw: Boolean(queuedJob.forceMainBw),
        forceMainColour: Boolean(queuedJob.forceMainColour)
      };

      const itemPayload = itemRecord
        ? (typeof itemRecord.payload === 'string' ? JSON.parse(itemRecord.payload || '{}') : (itemRecord.payload || {}))
        : {};
      const itemFileRefs = itemRecord
        ? (typeof itemRecord.file_refs === 'string' ? JSON.parse(itemRecord.file_refs || '[]') : (itemRecord.file_refs || []))
        : [];

      return res.json({
        ok: true,
        type: 'print',
        jobs: [jobPayload],
        job: jobPayload,
        targetPrinter: queuedJob.printer,
        item: {
          id: itemRecord ? itemRecord.id : queuedJob.item_id,
          order_id: itemRecord ? itemRecord.order_id : '',
          kind: itemRecord ? itemRecord.kind : 'document_bw',
          payload: itemPayload,
          file_refs: itemFileRefs,
          printer_role: itemRecord ? itemRecord.printer_role : 'bw',
          order_number: orderRecord ? orderRecord.order_number : '',
          pickup_code: orderRecord ? orderRecord.pickup_code : ''
        }
      });
    }

    // 2. Check for early preparation items (memory-first; only scan ZCQL when shouldPollDb)
    let prepItem = null;
    for (const it of memOrderItems.values()) {
      if (it.status === 'preparing') {
        prepItem = it;
        break;
      }
    }
    if (!prepItem && shouldPollDb) {
      try {
        const itemRows = await zcql.executeZCQLQuery(
          `SELECT id, order_id, kind, status, payload, price, file_refs, printer_role FROM order_items WHERE status = 'preparing' LIMIT 1`
        );
        if (itemRows && itemRows.length > 0) {
          prepItem = itemRows[0].order_items;
        }
      } catch (_) {}
    }

    if (shouldPollDb && !queuedJob && !prepItem) {
      epochs._jobsDirty = false;
      epochs._lastAgentDbPoll = now;
    }

    if (prepItem) {
      // Lease preparation atomically in memory + ZCQL so another PC doesn't duplicate download/render
      prepItem.status = 'preparing_active';
      prepItem._prepLeasedAt = now;
      memOrderItems.set(prepItem.id, prepItem);
      if (zcql) {
        try {
          await zcql.executeZCQLQuery(
            `UPDATE order_items SET status = 'preparing_active' WHERE id = '${esc(prepItem.id)}'`
          );
        } catch (_) {}
      }

      let orderRecord = memOrders.get(prepItem.order_id) || null;
      if (!orderRecord && zcql) {
        try {
          const orderRows = await zcql.executeZCQLQuery(
            `SELECT id, order_number, pickup_code FROM orders WHERE id = '${esc(prepItem.order_id)}'`
          );
          if (orderRows && orderRows.length > 0) {
            orderRecord = orderRows[0].orders;
          }
        } catch (_) {}
      }

      const prepPayloadObj = typeof prepItem.payload === 'string' ? JSON.parse(prepItem.payload || '{}') : (prepItem.payload || {});
      const prepFileRefs = typeof prepItem.file_refs === 'string' ? JSON.parse(prepItem.file_refs || '[]') : (prepItem.file_refs || []);

      return res.json({
        type: 'prepare',
        item: {
          id: prepItem.id,
          order_id: prepItem.order_id,
          kind: prepItem.kind,
          payload: prepPayloadObj,
          file_refs: prepFileRefs,
          printer_role: prepItem.printer_role,
          order_number: orderRecord ? orderRecord.order_number : '',
          pickup_code: orderRecord ? orderRecord.pickup_code : ''
        }
      });
    }

    // Nothing to do
    return res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: 'Failed to poll jobs: ' + err.message });
  }
});

/* ─── 4. EARLY PREPARATION READY NOTIFICATION ────────────────────── */
router.post('/items/:id/ready', async (req, res) => {
  try {
    const itemId = req.params.id;
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    const memIt = memOrderItems.get(itemId);
    if (memIt && ['preparing', 'preparing_active'].includes(memIt.status)) {
      memIt.status = 'ready_to_print';
    }

    if (zcql) {
      await zcql.executeZCQLQuery(
        `UPDATE order_items SET status = 'ready_to_print' WHERE id = '${esc(itemId)}'`
      );
    }
    res.json({ ok: true, itemId, status: 'ready_to_print' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update item ready status: ' + err.message });
  }
});

/* ─── 5. PRINT PROGRESS REPORTING (1Hz real-time updates) ──────────── */
router.post('/jobs/:id/progress', async (req, res) => {
  try {
    const jobId = req.params.id;
    const { pages_done, pages_total } = req.body;
    const now = nowSec();
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    let itemId = null;
    let orderId = null;

    const j = memPrintJobs.get(jobId);
    if (j) {
      j.pages_done = Number(pages_done || 0);
      j.pages_total = Number(pages_total || 1);
      j.status = 'printing';
      itemId = j.item_id || j.itemId;
    }

    if (itemId) {
      const it = memOrderItems.get(itemId);
      if (it) {
        it.status = 'printing';
        orderId = it.order_id;
      }
    }

    if (orderId) {
      const o = memOrders.get(orderId);
      if (o) o.status = 'printing';
    }

    if (zcql) {
      try {
        await zcql.executeZCQLQuery(
          `UPDATE print_jobs SET pages_done = ${Number(pages_done || 0)}, pages_total = ${Number(pages_total || 1)}, status = 'printing', updated_at = ${now} WHERE id = '${esc(jobId)}'`
        );
      } catch (_) {}

      try {
        if (!itemId) {
          const jobRows = await zcql.executeZCQLQuery(`SELECT item_id FROM print_jobs WHERE id = '${esc(jobId)}'`).catch(() => []);
          if (jobRows && jobRows.length > 0) itemId = jobRows[0].print_jobs.item_id;
        }
        if (itemId) {
          await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'printing' WHERE id = '${esc(itemId)}'`).catch(() => {});
          if (!orderId) {
            const itemRows = await zcql.executeZCQLQuery(`SELECT order_id FROM order_items WHERE id = '${esc(itemId)}'`).catch(() => []);
            if (itemRows && itemRows.length > 0) orderId = itemRows[0].order_items.order_id;
          }
          if (orderId) {
            await zcql.executeZCQLQuery(`UPDATE orders SET status = 'printing', updated_at = ${now} WHERE id = '${esc(orderId)}'`).catch(() => {});
          }
        }
      } catch (_) {}
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record progress: ' + err.message });
  }
});

/* ─── 6. PRINT JOB COMPLETION ─────────────────────────────────────── */
router.post('/jobs/:id/complete', async (req, res) => {
  try {
    const jobId = req.params.id;
    const { pages_printed } = req.body;
    const now = nowSec();
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    let itemId = null;
    let orderId = null;

    const j = memPrintJobs.get(jobId);
    if (j) {
      j.status = 'completed';
      j.pages_done = Number(pages_printed || j.pages_total || 1);
      itemId = j.item_id || j.itemId;
    }

    // Fetch delete delay from warm shop settings first (avoid extra ZCQL query on every job completion)
    let deleteDelayMinutes = Number(global.__printbk_shop_settings?.delete_delay_minutes || 0);
    if (!deleteDelayMinutes && zcql) {
      try {
        const sRows = await zcql.executeZCQLQuery(`SELECT delete_delay_minutes FROM shop_settings WHERE id = 'default' LIMIT 1`);
        if (sRows && sRows.length > 0) {
          deleteDelayMinutes = Number(sRows[0].shop_settings.delete_delay_minutes || 5);
        }
      } catch (_) {}
    }
    if (!deleteDelayMinutes) deleteDelayMinutes = 5;
    const deleteAfter = now + (deleteDelayMinutes * 60);

    // Update in-memory structures
    if (itemId) {
      const it = memOrderItems.get(itemId);
      if (it) {
        it.status = 'printed';
        it.printed_at = now;
        it.delete_after = deleteAfter;
        orderId = it.order_id;
      }
    }

    if (orderId) {
      const o = memOrders.get(orderId);
      if (o) {
        // Check if all items in order are finished
        let allDone = true;
        for (const item of memOrderItems.values()) {
          if (item.order_id === orderId && !['printed', 'done', 'failed', 'cancelled'].includes(item.status)) {
            allDone = false;
            break;
          }
        }
        if (allDone) o.status = 'ready';
      }
    }

    // Retire any sibling queued/sending/printing jobs for the same item so it can NEVER reprint
    if (itemId) {
      for (const pj of memPrintJobs.values()) {
        if ((pj.item_id === itemId || pj.itemId === itemId) && pj.id !== jobId && ['queued', 'sending', 'printing'].includes(pj.status)) {
          pj.status = 'completed';
          pj.updated_at = now;
        }
      }
    }

    if (zcql) {
      let dbPagesTotal = 1;
      try {
        if (!itemId) {
          const jobRows = await zcql.executeZCQLQuery(`SELECT item_id, pages_total FROM print_jobs WHERE id = '${esc(jobId)}'`);
          if (jobRows && jobRows.length > 0) {
            itemId = jobRows[0].print_jobs.item_id;
            dbPagesTotal = Number(jobRows[0].print_jobs.pages_total || 1);
          }
        }
        const total = Number(pages_printed || memPrintJobs.get(jobId)?.pages_total || dbPagesTotal || 1);
        await zcql.executeZCQLQuery(
          `UPDATE print_jobs SET status = 'completed', pages_done = ${total}, updated_at = ${now} WHERE id = '${esc(jobId)}'`
        ).catch(() => {});
        if (itemId) {
          await zcql.executeZCQLQuery(
            `UPDATE print_jobs SET status = 'completed', updated_at = ${now} WHERE item_id = '${esc(itemId)}' AND id != '${esc(jobId)}'`
          ).catch(() => {});
        }
      } catch (_) {}

      if (itemId) {
        try {
          await zcql.executeZCQLQuery(
            `UPDATE order_items SET status = 'printed', printed_at = ${now}, delete_after = ${deleteAfter} WHERE id = '${esc(itemId)}'`
          );
        } catch (_) {}

        if (!orderId) {
          try {
            const itemRows = await zcql.executeZCQLQuery(`SELECT order_id FROM order_items WHERE id = '${esc(itemId)}'`);
            if (itemRows && itemRows.length > 0) {
              orderId = itemRows[0].order_items.order_id;
            }
          } catch (_) {}
        }
      }

      if (orderId) {
        try {
          const remainingRows = await zcql.executeZCQLQuery(
            `SELECT id FROM order_items WHERE order_id = '${esc(orderId)}' AND status NOT IN ('printed', 'done', 'failed', 'cancelled')`
          );
          if (!remainingRows || remainingRows.length === 0) {
            await zcql.executeZCQLQuery(
              `UPDATE orders SET status = 'ready', updated_at = ${now} WHERE id = '${esc(orderId)}'`
            );
          }
        } catch (_) {}

        try {
          const auditId = crypto.randomUUID();
          await zcql.executeZCQLQuery(
            `INSERT INTO order_events (id, order_id, item_id, actor_type, actor_label, action, from_status, to_status, timestamp) VALUES ('${auditId}', '${esc(orderId)}', '${esc(itemId || '')}', 'agent', '${esc(req.agentDevice?.label || 'Print Agent')}', 'printed', 'printing', 'printed', ${now})`
          );
        } catch (_) {}
      }
    }

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp, 'all');
    }

    return res.json({ ok: true, jobId, itemId, delete_after: deleteAfter });
  } catch (err) {
    res.status(500).json({ error: 'Failed to complete job: ' + err.message });
  }
});

/* ─── 7. PRINT JOB FAILURE ────────────────────────────────────────── */
router.post('/jobs/:id/fail', async (req, res) => {
  try {
    const jobId = req.params.id;
    const { error_code, error_message } = req.body;
    const now = nowSec();
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    // Always update in-memory state regardless of whether ZCQL is present
    let itemId = null;
    const j = memPrintJobs.get(jobId);
    if (j) {
      j.status = 'failed';
      j.error_code = error_code || 'PRINTER_ERROR';
      j.error_message = error_message || 'Failed';
      j.updated_at = now;
      itemId = j.item_id || j.itemId;
    }
    if (itemId) {
      const it = memOrderItems.get(itemId);
      if (it) it.status = 'failed';
    }

    if (zcql) {
      await zcql.executeZCQLQuery(
        `UPDATE print_jobs SET status = 'failed', error_code = '${esc(error_code || 'PRINTER_ERROR')}', error_message = '${esc(error_message || 'Print execution failed')}', updated_at = ${now} WHERE id = '${esc(jobId)}'`
      ).catch(() => {});

      try {
        if (!itemId) {
          const jobRows = await zcql.executeZCQLQuery(`SELECT item_id FROM print_jobs WHERE id = '${esc(jobId)}'`);
          if (jobRows && jobRows.length > 0) itemId = jobRows[0].print_jobs.item_id;
        }
        if (itemId) {
          const it = memOrderItems.get(itemId);
          if (it) it.status = 'failed';
          await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'failed' WHERE id = '${esc(itemId)}'`).catch(() => {});

          const itemRows = await zcql.executeZCQLQuery(`SELECT order_id FROM order_items WHERE id = '${esc(itemId)}'`).catch(() => []);
          if (itemRows && itemRows.length > 0) {
            const orderId = itemRows[0].order_items.order_id;
            const auditId = crypto.randomUUID();
            await zcql.executeZCQLQuery(
              `INSERT INTO order_events (id, order_id, item_id, actor_type, actor_label, action, from_status, to_status, timestamp) VALUES ('${auditId}', '${esc(orderId)}', '${esc(itemId)}', 'agent', '${esc(req.agentDevice?.label || 'Print Agent')}', 'print_failed', 'printing', 'failed', ${now})`
            ).catch(() => {});
          }
        }
      } catch (_) {}
    }

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp).catch(() => {});
    }

    res.json({ ok: true, jobId, itemId, status: 'failed' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to record failure: ' + err.message });
  }
});

/* ─── 8. UNIFIED STATUS REPORTING ─────────────────────────────────── */
router.post('/jobs/:id/status', async (req, res) => {
  const { status, progressPages, pagesDone, pages_done, pages_total } = req.body;
  const jobId = req.params.id;
  const now = nowSec();
  const catalystApp = getCatalystApp(req);
  const zcql = catalystApp ? catalystApp.zcql() : null;

  const j = memPrintJobs.get(jobId);
  const targetItemId = j?.item_id || j?.itemId;
  const it = targetItemId ? memOrderItems.get(targetItemId) : null;
  const ord = it ? memOrders.get(it.order_id) : null;

  if (status === 'printed' || status === 'completed') {
    const total = Number(pagesDone || pages_done || 1);
    if (j) {
      j.status = 'completed';
      j.pages_done = total;
    }
    if (it) {
      it.status = 'printed';
      it.printed_at = now;
      it.delete_after = now + 300;
    }
    if (ord) {
      let allDone = true;
      for (const item of memOrderItems.values()) {
        if (item.order_id === it?.order_id && !['printed', 'done', 'failed', 'cancelled'].includes(item.status)) {
          allDone = false;
          break;
        }
      }
      if (allDone) {
        ord.status = 'ready';
        ord.updated_at = now;
      }
    }

    if (zcql) {
      try {
        await zcql.executeZCQLQuery(`UPDATE print_jobs SET status = 'completed', pages_done = ${total}, updated_at = ${now} WHERE id = '${esc(jobId)}'`);
        const jobRows = await zcql.executeZCQLQuery(`SELECT item_id FROM print_jobs WHERE id = '${esc(jobId)}'`);
        if (jobRows && jobRows.length > 0) {
          const itemId = jobRows[0].print_jobs.item_id;
          await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'printed', printed_at = ${now}, delete_after = ${now + 300} WHERE id = '${esc(itemId)}'`);
          const itemRows = await zcql.executeZCQLQuery(`SELECT order_id FROM order_items WHERE id = '${esc(itemId)}'`);
          if (itemRows && itemRows.length > 0) {
            const orderId = itemRows[0].order_items.order_id;
            const remainingRows = await zcql.executeZCQLQuery(
              `SELECT id FROM order_items WHERE order_id = '${esc(orderId)}' AND status NOT IN ('printed', 'done', 'failed', 'cancelled')`
            );
            if (!remainingRows || remainingRows.length === 0) {
              await zcql.executeZCQLQuery(`UPDATE orders SET status = 'ready', updated_at = ${now} WHERE id = '${esc(orderId)}'`);
            }
          }
        }
      } catch (_) {}
    }
    return res.json({ ok: true, status: 'printed', jobId });
  } else if (status === 'failed') {
    if (j) j.status = 'failed';
    if (it) it.status = 'failed';
    if (zcql) {
      try {
        await zcql.executeZCQLQuery(`UPDATE print_jobs SET status = 'failed', updated_at = ${now} WHERE id = '${esc(jobId)}'`);
      } catch (_) {}
    }
    return res.json({ ok: true, status: 'failed', jobId });
  } else {
    // Printing / in progress
    const done = Number(progressPages || pages_done || 0);
    const tot = Number(pages_total || 1);
    if (j) {
      j.status = 'printing';
      j.pages_done = done;
      j.pages_total = tot;
    }
    if (it) {
      it.status = 'printing';
    }
    if (ord) {
      ord.status = 'printing';
      ord.updated_at = now;
    }

    if (zcql) {
      try {
        await zcql.executeZCQLQuery(`UPDATE print_jobs SET status = 'printing', pages_done = ${done}, pages_total = ${tot}, updated_at = ${now} WHERE id = '${esc(jobId)}'`);
        const jobRows = await zcql.executeZCQLQuery(`SELECT item_id FROM print_jobs WHERE id = '${esc(jobId)}'`);
        if (jobRows && jobRows.length > 0) {
          const itemId = jobRows[0].print_jobs.item_id;
          await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'printing' WHERE id = '${esc(itemId)}'`);
          const itemRows = await zcql.executeZCQLQuery(`SELECT order_id FROM order_items WHERE id = '${esc(itemId)}'`);
          if (itemRows && itemRows.length > 0) {
            const orderId = itemRows[0].order_items.order_id;
            await zcql.executeZCQLQuery(`UPDATE orders SET status = 'printing', updated_at = ${now} WHERE id = '${esc(orderId)}'`);
          }
        }
      } catch (_) {}
    }
    return res.json({ ok: true, status: 'printing', jobId });
  }
});

// 5. Revoke Agent Device
router.post('/devices/:id/revoke', async (req, res) => {
  try {
    const targetId = req.params.id;
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    if (zcql) {
      await zcql.executeZCQLQuery(
        `UPDATE agent_devices SET revoked = true, updated_at = ${now} WHERE id = '${esc(targetId)}'`
      ).catch(() => {});
    }

    for (const dev of memAgentDevices.values()) {
      if (dev.id === targetId) {
        dev.revoked = true;
        dev.last_seen_at = now;
      }
    }

    res.json({ ok: true, deviceId: targetId, revoked: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke agent device: ' + err.message });
  }
});

module.exports = router;
