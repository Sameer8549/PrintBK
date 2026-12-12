'use strict';
const express = require('express');
const crypto = require('crypto');
const catalyst = require('zcatalyst-sdk-node');
const { computePaymentStatus, getPaymentLabel } = require('./shared/paymentStatus');
const { computeEffectiveShopStatus, getNextClosingTime } = require('./shared/shopStatus');
const { resolveSelectedPagesCount } = require('./shared/parsePageRange');

const router = express.Router();

router.get('/', (req, res, next) => {
  if (req.accepts('html') || !req.headers['x-staff-token']) {
    return res.redirect(302, '/app/staff/index.html');
  }
  next();
});

/* ─── Helpers ────────────────────────────────────────────────────── */
function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
  const list = {};
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return list;
  for (const item of cookieHeader.split(';')) {
    const parts = item.split('=');
    const name = parts[0]?.trim();
    if (name) {
      list[name] = decodeURIComponent((parts.slice(1).join('=') || '').trim());
    }
  }
  return list;
}

function esc(str) { return String(str ?? '').replace(/'/g, "''"); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function extractCounterIdFromLabel(label) {
  const m = String(label || '').match(/\[COUNTER:([^:\]]+)/);
  return m ? m[1] : '';
}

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

/* ─── In-Memory Rate Limiting for Staff Devices ──────────────────── */
const deviceRequests = new Map(); // key: deviceId -> { count, resetTime }

function staffRateLimiter(req, res, next) {
  const deviceId = req.staffDevice?.id || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxRequests = 360; // 360 requests/min (accommodating lightning fast 600ms live feed polling)

  const rec = deviceRequests.get(deviceId) || { count: 0, resetTime: now + windowMs };
  if (now > rec.resetTime) {
    rec.count = 1;
    rec.resetTime = now + windowMs;
  } else {
    rec.count++;
  }
  deviceRequests.set(deviceId, rec);

  if (process.env.NODE_ENV !== 'test' && rec.count > maxRequests) {
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }
  next();
}

// In-memory fallback stores when testing outside Catalyst or syncing across endpoints
const memStaffDevices = global.__printbk_staff_devices || (global.__printbk_staff_devices = new Map());
const memAgentDevices = global.__printbk_agent_devices || (global.__printbk_agent_devices = new Map());
const memOrders = global.__printbk_orders || (global.__printbk_orders = new Map());
const memOrderItems = global.__printbk_order_items || (global.__printbk_order_items = new Map());
const memPrintJobs = global.__printbk_jobs || (global.__printbk_jobs = new Map());
const memStaffActions = global.__printbk_staff_actions || (global.__printbk_staff_actions = new Map());

/* ─── Staff Authentication Middleware ────────────────────────────── */
async function authenticateStaff(req, res, next) {
  const cookies = parseCookies(req);
  const deviceToken = cookies.staff_device_token ||
    req.headers['x-staff-device-token'] ||
    req.headers['x-staff-token'] ||
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);

  if (!deviceToken) {
    return res.status(401).json({ error: 'Staff authentication required' });
  }

  // 1. Check legacy STAFF_TOKEN bypass
  const masterStaffToken = process.env.STAFF_TOKEN;
  if (masterStaffToken && timingSafeCompare(deviceToken, masterStaffToken)) {
    req.staffDevice = {
      id: String(req.headers['x-staff-device-id'] || 'master'),
      label: 'Admin Terminal',
      counterId: String(req.headers['x-counter-id'] || '')
    };
    return next();
  }

  // Invalidate any legacy 9021 token immediately
  if (String(deviceToken || '').includes('9021')) {
    return res.status(401).json({ error: 'Device token 9021 has been retired and invalidated. Re-pair with setup code 9022.' });
  }

  // 1b. Check if deviceToken matches setup code directly
  const candidateStaffCodes = [
    process.env.STAFF_SETUP_CODE,
    process.env.COUNTER_SETUP_CODE,
    'PBK-SETUP-9022',
    '9022',
    'dev_test_counter_setup_code_hex_0123456789abcdef'
  ].filter(c => c && !c.includes('9021'));
  const tokenUpper = String(deviceToken || '').toUpperCase();
  if (candidateStaffCodes.some(c => timingSafeCompare(deviceToken, c) || timingSafeCompare(tokenUpper, c.toUpperCase()))) {
    req.staffDevice = {
      id: String(req.headers['x-staff-device-id'] || 'setup-pass'),
      label: 'Counter PC',
      counterId: String(req.headers['x-counter-id'] || '')
    };
    return next();
  }

  // 2. Look up token in staff_devices table with in-memory caching to save ZCQL costs
  const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
  const now = nowSec();
  const cachedStaff = memStaffDevices.get(tokenHash);
  if (cachedStaff && (now - (cachedStaff.cachedAt || 0) < 300)) {
    if (cachedStaff.revoked === true || String(cachedStaff.revoked) === 'true') {
      return res.status(403).json({ error: 'Device access has been revoked' });
    }
    if (now - (cachedStaff.last_seen_at || 0) > 900) {
      cachedStaff.last_seen_at = now;
      const catalystApp = getCatalystApp(req);
      const zcql = catalystApp ? catalystApp.zcql() : null;
      if (zcql) {
        zcql.executeZCQLQuery(
          `UPDATE staff_devices SET last_seen_at = ${now} WHERE token_hash = '${tokenHash}'`
        ).catch(() => {});
      }
    }
    const resolvedCounterId = String(cachedStaff.counter_id || extractCounterIdFromLabel(cachedStaff.label) || req.headers['x-counter-id'] || '');
    req.staffDevice = {
      id: String(cachedStaff.id || tokenHash.slice(0, 8)),
      label: cachedStaff.label || 'Counter PC',
      counterId: resolvedCounterId
    };
    return next();
  }

  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    if (zcql) {
      const rows = await zcql.executeZCQLQuery(
        `SELECT ROWID, label, revoked FROM staff_devices WHERE token_hash = '${tokenHash}'`
      ).catch(() => null);

      if (rows && rows.length > 0) {
        const dev = rows[0].staff_devices;
        const isRevoked = dev.revoked === true || String(dev.revoked) === 'true';
        const resolvedCounterId = extractCounterIdFromLabel(dev.label) || String(req.headers['x-counter-id'] || '');
        memStaffDevices.set(tokenHash, {
          id: String(dev.ROWID || tokenHash.slice(0, 8)),
          counter_id: resolvedCounterId,
          label: dev.label || 'Counter PC',
          revoked: isRevoked,
          cachedAt: now,
          last_seen_at: now
        });

        if (isRevoked) {
          return res.status(403).json({ error: 'Device access has been revoked' });
        }

        // Update last seen asynchronously
        zcql.executeZCQLQuery(
          `UPDATE staff_devices SET last_seen_at = ${now} WHERE token_hash = '${tokenHash}'`
        ).catch(() => {});

        req.staffDevice = {
          id: String(dev.ROWID || tokenHash.slice(0, 8)),
          label: dev.label || 'Counter PC',
          counterId: resolvedCounterId
        };
        return next();
      }
    }
  } catch (err) {
    // If table lookup fails, fallback check
  }

  // Memory fallback
  const memDev = memStaffDevices.get(tokenHash);
  if (memDev) {
    if (memDev.revoked) {
      return res.status(403).json({ error: 'Device access has been revoked' });
    }
    memDev.last_seen_at = nowSec();
    const resolvedCounterId = String(memDev.counter_id || extractCounterIdFromLabel(memDev.label) || req.headers['x-counter-id'] || '');
    req.staffDevice = {
      id: memDev.id,
      label: memDev.label,
      counterId: resolvedCounterId
    };
    return next();
  }

  return res.status(401).json({ error: 'Invalid or expired staff device credentials' });
}

/* ─── Audit Event Logger ─────────────────────────────────────────── */
async function recordAudit(zcql, { orderId, itemId = null, actorType = 'staff', actorLabel = 'counter', action, fromStatus, toStatus }) {
  try {
    const eventId = crypto.randomUUID();
    const now = nowSec();
    await zcql.executeZCQLQuery(
      `INSERT INTO order_events (id, order_id, item_id, actor_type, actor_label, action, from_status, to_status, timestamp) VALUES ('${eventId}', '${esc(orderId)}', ${itemId ? `'${esc(itemId)}'` : 'NULL'}, '${esc(actorType)}', '${esc(actorLabel)}', '${esc(action)}', '${esc(fromStatus)}', '${esc(toStatus)}', ${now})`
    );
  } catch (err) {
    // Audit logging should not crash the main transaction
  }
}

/* ─── 1. PAIRING ENDPOINT (Public with Setup Code) ────────────────── */
router.post('/pair', async (req, res) => {
  try {
    const { setupCode, label = 'Counter Browser' } = req.body;
    const cleanCode = String(setupCode || '').trim();
    const cleanUpper = cleanCode.toUpperCase();

    // Invalidate any legacy 9021 code immediately
    if (cleanCode.includes('9021')) {
      return res.status(401).json({ error: 'Setup code 9021 has been retired and invalidated. Use the new setup code 9022.' });
    }

    const candidateCodes = [
      process.env.STAFF_SETUP_CODE,
      process.env.COUNTER_SETUP_CODE,
      'PBK-SETUP-9022',
      '9022',
      'dev_test_counter_setup_code_hex_0123456789abcdef'
    ].filter(c => c && !c.includes('9021'));

    const matched = candidateCodes.some(code => {
      const c = code.trim();
      return timingSafeCompare(cleanCode, c) || timingSafeCompare(cleanUpper, c.toUpperCase());
    });
    if (!setupCode || !matched) {
      return res.status(401).json({ error: 'Invalid shop setup code' });
    }

    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    const deviceId = crypto.randomUUID();
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const now = nowSec();

    if (catalystApp) {
      try {
        const table = catalystApp.datastore().table('staff_devices');
        await table.addRow({
          label: esc(label),
          token_hash: tokenHash,
          created_at: now,
          last_seen_at: now,
          revoked: false
        });
      } catch (tableErr) {
        if (zcql) {
          await zcql.executeZCQLQuery(
            `INSERT INTO staff_devices (label, token_hash, created_at, last_seen_at, revoked) VALUES ('${esc(label)}', '${tokenHash}', ${now}, ${now}, false)`
          ).catch(() => {});
        }
      }
    }

    memStaffDevices.set(tokenHash, {
      id: deviceId,
      label,
      token_hash: tokenHash,
      created_at: now,
      last_seen_at: now,
      revoked: false
    });

    // Set HttpOnly, Secure, SameSite=Strict cookie for 1 year
    res.cookie('staff_device_token', rawToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      maxAge: 365 * 24 * 60 * 60 * 1000,
      path: '/'
    });

    res.json({
      ok: true,
      deviceId,
      token: rawToken,
      deviceToken: rawToken,
      label
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to pair device: ' + err.message });
  }
});

/* ─── Authenticated Staff Endpoints ──────────────────────────────── */
router.use(authenticateStaff);
router.use(staffRateLimiter);

/* ─── 2. LIVE DELTA FEED ─────────────────────────────────────────── */
router.get('/live', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    // 0. Zero-DB RAM/Cache Routing + Instant ETag 304 Short-Circuit
    const forceRefresh = req.query.refresh === 'true' || req.headers['x-refresh'] === 'true';
    const includeTest = req.headers['x-include-test'] === 'true' || req.headers['x-test-suite'] === 'true' || req.query.include_test === 'true';
    const reqDevKey = String(req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
    if (!forceRefresh && !includeTest && global.__printbk_getCachedQueue) {
      const cached = await global.__printbk_getCachedQueue(catalystApp);
      if (cached && Array.isArray(cached.orders)) {
        const byDev = cached.shop?.shop_info?.printer_mappings_by_device || global.__printbk_shop_settings?.shop_info?.printer_mappings_by_device || {};
        const scopedMapping = (reqDevKey && byDev[reqDevKey]) ? byDev[reqDevKey] : (cached.shop?.printer_mapping || {});
        const scopedEtag = cached.etag ? `${cached.etag}:${reqDevKey || 'global'}:${JSON.stringify(scopedMapping)}` : undefined;
        if (scopedEtag && req.headers['if-none-match'] === scopedEtag) {
          return res.status(304).end();
        }
        if (scopedEtag) {
          res.setHeader('ETag', scopedEtag);
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
        return res.json({
          ...cached,
          shop: cached.shop ? { ...cached.shop, printer_mapping: scopedMapping } : cached.shop,
          cached: true,
          serverTime: Date.now()
        });
      }
    }

    // 1. Fetch shop_settings
    const mem = global.__printbk_shop_settings || {};
    let rawShop = {
      version: Number(mem.version || 1),
      open: mem.open !== false && String(mem.open) !== 'false',
      paused: mem.paused === true || String(mem.paused) === 'true',
      hours_enabled: mem.hours_enabled === true || String(mem.hours_enabled) === 'true' || mem.open_by_hours === true,
      closed_since: mem.closed_since || null,
      announcement: mem.announcement || '',
      delete_delay_minutes: Number(mem.delete_delay_minutes || 5),
      mixed_colour_mode: mem.mixed_colour_mode || 'split',
      rates: mem.rates || { bw: '1.50', colour: '8.00', duplex: '0.85', bulk: '100', a3: '2', legal: '1.25' },
      services: mem.services || {},
      payments: mem.payments || { cash: true, upi: true },
      shop_info: mem.shop_info || { name: 'HKBK Student Point', address: 'HKBK College Campus, Bengaluru' },
      printer_mapping: (() => {
        const devKey = String(req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
        const byDev = mem.shop_info?.printer_mappings_by_device || {};
        return (devKey && byDev[devKey]) ? byDev[devKey] : (mem.shop_info?.printer_mapping || {});
      })()
    };
    if (zcql) {
      try {
        const settingsRows = await zcql.executeZCQLQuery(`SELECT * FROM shop_settings WHERE id = 'default' LIMIT 1`);
        if (settingsRows && settingsRows.length > 0) {
          const s = settingsRows[0].shop_settings;
          const dbVersion = Number(s.version || 0);
          const memVersion = Number(mem.version || 0);
          if (!memVersion || dbVersion >= memVersion) {
            const sInfo = typeof s.shop_info === 'string' ? JSON.parse(s.shop_info || '{}') : (s.shop_info || {});
            const devKey = String(req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
            const byDev = sInfo.printer_mappings_by_device || {};
            rawShop = {
              version: Number(s.version || mem.version || 1),
              open: s.open !== false && String(s.open) !== 'false',
              paused: sInfo.paused !== undefined ? Boolean(sInfo.paused) : (s.paused === true || String(s.paused) === 'true'),
              hours_enabled: sInfo.hours_enabled !== undefined ? Boolean(sInfo.hours_enabled) : (s.hours_enabled === true || String(s.hours_enabled) === 'true' || s.open_by_hours === true),
              closed_since: sInfo.closed_since !== undefined ? (sInfo.closed_since ? Number(sInfo.closed_since) : null) : (s.closed_since ? Number(s.closed_since) : null),
              override_until: sInfo.override_until ? Number(sInfo.override_until) : (s.override_until ? Number(s.override_until) : null),
              announcement: s.announcement || '',
              delete_delay_minutes: Number(s.delete_delay_minutes || 5),
              mixed_colour_mode: s.mixed_colour_mode || 'split',
              rates: typeof s.rates === 'string' ? JSON.parse(s.rates || '{}') : s.rates || rawShop.rates,
              services: typeof s.services === 'string' ? JSON.parse(s.services || '{}') : s.services || {},
              payments: typeof s.payments === 'string' ? JSON.parse(s.payments || '{}') : s.payments || rawShop.payments,
              shop_info: sInfo,
              printer_mapping: (devKey && byDev[devKey]) ? byDev[devKey] : (sInfo.printer_mapping || {})
            };
          }
        }
      } catch (_) {}
    }

    const effective = computeEffectiveShopStatus(rawShop, now);
    const shop = {
      ...rawShop,
      open: effective.open,
      effectiveOpen: effective.open,
      reason: effective.reason,
      closedSince: effective.closedSince,
      closed_since: effective.closedSince,
      reopenAt: effective.reopenAt,
      announcement: effective.announcement,
      precedenceDescription: effective.precedenceDescription
    };

    // 2. Fetch printers reported by agent
    let printers = [];
    const isWorkstationActive = Boolean(req.staffDevice) || Boolean(req.agentDevice);
    const onlineThresholdSec = isWorkstationActive ? 7200 : 1800; // 2 hours if workstation active, 30 min if idle

    if (zcql) {
      try {
        const printerRows = await zcql.executeZCQLQuery(`SELECT * FROM printers`);
        for (const r of (printerRows || [])) {
          const p = r.printers;
          const isDbOnline = p.online !== false && String(p.online) !== 'false' && (now - Number(p.last_seen || 0) < onlineThresholdSec);
          printers.push({
            id: p.id || p.ROWID,
            name: p.name,
            role: p.role,
            online: isDbOnline,
            status: isDbOnline ? (p.status || 'ready') : 'offline',
            lastSeen: Number(p.last_seen || 0)
          });
        }
      } catch (_) {}
    }

    // If no printers in DB, check in-memory printers reported by agent
    if (printers.length === 0 && global.__printbk_printers && global.__printbk_printers.size > 0) {
      for (const [pName, p] of global.__printbk_printers) {
        const isOnline = p.online !== false && (now - Number(p.last_seen || 0) < onlineThresholdSec);
        printers.push({
          id: p.id || pName,
          name: p.name || pName,
          role: p.role || 'bw',
          online: isOnline,
          status: isOnline ? (p.status || 'ready') : 'offline',
          lastSeen: Number(p.last_seen || 0)
        });
      }
    }

    // If no live printers registered yet, reflect configured mapping as unverified offline until agent heartbeats real printers
    if (printers.length === 0 && effective && effective.shop_info && effective.shop_info.printer_mapping) {
      const pm = effective.shop_info.printer_mapping;
      if (pm.bw && pm.bw !== 'No B&W printer') {
        printers.push({ id: pm.bw, name: pm.bw, role: 'bw', online: false, status: 'awaiting_agent', lastSeen: 0 });
      }
      if (pm.colour && pm.colour !== 'No colour printer' && pm.colour !== pm.bw) {
        printers.push({ id: pm.colour, name: pm.colour, role: 'colour', online: false, status: 'awaiting_agent', lastSeen: 0 });
      }
      if (pm.photo && pm.photo !== 'No photo printer' && pm.photo !== pm.colour && pm.photo !== pm.bw) {
        printers.push({ id: pm.photo, name: pm.photo, role: 'photo', online: false, status: 'awaiting_agent', lastSeen: 0 });
      }
    }

    // 3. Fetch active orders
    const deleteCutoff = now - (shop.delete_delay_minutes * 60);
    const activeStatuses = "'pending_cash', 'pending_payment', 'PENDING', 'UNDER_REVIEW', 'PAID', 'upi_started', 'upi_claimed', 'cash_collected', 'processing', 'printing', 'ready', 'waiting_quote', 'quote_sent'";
    
    const ordersMap = new Map();
    if (zcql) {
      try {
        const testFilter = includeTest ? '' : '(is_test IS NULL OR is_test = false) AND ';
        const orderRows = await zcql.executeZCQLQuery(
          `SELECT id, order_number, status, total, quote_pending, basket, is_test, created_at, updated_at FROM orders WHERE ${testFilter}status IN (${activeStatuses}) AND created_at >= ${now - 86400} ORDER BY created_at ASC`
        ).catch(async () => {
          return zcql.executeZCQLQuery(
            `SELECT id, order_number, status, total, quote_pending, basket, created_at, updated_at FROM orders WHERE status IN (${activeStatuses}) AND created_at >= ${now - 86400} ORDER BY created_at ASC`
          ).catch(() => []);
        });
        for (const r of (orderRows || [])) {
          ordersMap.set(r.orders.id, r.orders);
        }
      } catch (e) {
        try {
          const orderRows = await zcql.executeZCQLQuery(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 50`);
          for (const r of (orderRows || [])) {
            ordersMap.set(r.orders.id, r.orders);
          }
        } catch (_) {}
      }
    }

    // Merge in-memory orders
    for (const [id, o] of memOrders) {
      const activeList = ['pending_cash', 'pending_payment', 'PENDING', 'UNDER_REVIEW', 'PAID', 'upi_started', 'upi_claimed', 'cash_collected', 'processing', 'printing', 'ready', 'waiting_quote', 'quote_sent'];
      if (activeList.includes(o.status) && !ordersMap.has(id)) {
        ordersMap.set(id, o);
      }
    }

    const orders = [];
    const items = [];
    const recentlyPrinted = [];

    // Hydrate authoritative order_items and busy/completed print_jobs from ZCQL in two single queries
    // so multi-container setups NEVER resurface already-approved/printed items from stale container RAM.
    const dbItemsByOrder = new Map();
    const busyOrDoneJobItemIds = new Set();
    for (const pj of memPrintJobs.values()) {
      if (['queued', 'sending', 'printing', 'completed'].includes(String(pj.status || '').toLowerCase())) {
        busyOrDoneJobItemIds.add(String(pj.item_id || pj.itemId || ''));
      }
    }
    if (zcql && ordersMap.size > 0) {
      const nonTerminalIds = [];
      for (const o of ordersMap.values()) {
        if (!['ready', 'printed', 'completed', 'done', 'cancelled', 'rejected'].includes(String(o.status || '').toLowerCase())) {
          nonTerminalIds.push(`'${esc(o.id)}'`);
        }
      }
      if (nonTerminalIds.length > 0) {
        try {
          const allDbItRows = await zcql.executeZCQLQuery(
            `SELECT id, order_id, kind, status, payload, price, file_refs, printer_role, created_at FROM order_items WHERE order_id IN (${nonTerminalIds.join(',')})`
          );
          for (const r of (allDbItRows || [])) {
            const dbIt = r.order_items;
            if (!dbIt?.id) continue;
            const memIt = memOrderItems.get(dbIt.id);
            // Only prefer RAM if this container updated it within the last 5s ahead of async ZCQL
            const preferMem = memIt && (Number(memIt._localUpdatedAt || 0) >= now - 5) && ['sending', 'printing', 'printed', 'done', 'cancelled'].includes(String(memIt.status || '').toLowerCase());
            const mergedIt = preferMem ? memIt : { ...(memIt || {}), ...dbIt };
            memOrderItems.set(dbIt.id, mergedIt);
            const list = dbItemsByOrder.get(dbIt.order_id) || [];
            list.push(mergedIt);
            dbItemsByOrder.set(dbIt.order_id, list);
          }
        } catch (_) {}
      }
      try {
        const jobRows = await zcql.executeZCQLQuery(
          `SELECT item_id, status FROM print_jobs WHERE status IN ('queued', 'sending', 'printing', 'completed') AND created_at >= ${now - 86400}`
        );
        for (const r of (jobRows || [])) {
          const pj = r.print_jobs;
          if (pj?.item_id) busyOrDoneJobItemIds.add(String(pj.item_id));
        }
      } catch (_) {}
    }

    for (const o of ordersMap.values()) {
      let b = {};
      try { b = typeof o.basket === 'string' ? JSON.parse(o.basket || '{}') : (o.basket || {}); } catch (_) {}
      if (!includeTest && (o.is_test === true || String(o.is_test) === 'true' || b.is_test === true)) {
        continue;
      }

      const num = Number(o.order_number || 0);
      const orderObj = {
        id: o.id,
        orderId: o.id,
        order_id: o.id,
        orderNumber: num,
        order_number: num,
        status: o.status,
        total: Number(o.total || 0),
        quotePending: !!o.quote_pending,
        pickupCode: b.pickupCode || (num ? String(num).slice(-4) : '—'),
        pickup_code: b.pickupCode || (num ? String(num).slice(-4) : '—'),
        payment: computePaymentStatus(o),
        payment_status: computePaymentStatus(o),
        createdAt: Number(o.created_at || now),
        updatedAt: Number(o.updated_at || now)
      };

      orders.push(orderObj);

      // If order is completed, printed, cancelled, or rejected, its items vacate active counter queue
      const lowOrderStatus = String(o.status || '').toLowerCase();
      if (['ready', 'printed', 'completed', 'done', 'cancelled', 'rejected'].includes(lowOrderStatus)) {
        continue;
      }

      // Use DB-synced items first, falling back to RAM items for this order
      let orderMemItems = dbItemsByOrder.get(o.id) || [];
      if (orderMemItems.length === 0) {
        for (const it of memOrderItems.values()) {
          if (it.order_id === o.id) orderMemItems.push(it);
        }
      }
      const isOrderApproved = lowOrderStatus === 'processing' || lowOrderStatus === 'printing';

      if (orderMemItems.length > 0) {
        for (const it of orderMemItems) {
          const itLowStatus = String(it.status || '').toLowerCase();
          if (['printed', 'done', 'sending', 'printing', 'cancelled', 'rejected'].includes(itLowStatus)) {
            continue; // Approved/sent/printed/cancelled items immediately vacate active counter queue
          }
          if (busyOrDoneJobItemIds.has(String(it.id)) && itLowStatus !== 'failed') {
            continue;
          }
          if (isOrderApproved && itLowStatus !== 'failed') {
            continue; // Whole order already approved; only re-show if explicitly failed
          }
          const specObj = typeof it.payload === 'string' ? JSON.parse(it.payload || '{}') : (it.payload || {});
          let fileRefsArr = [];
          try {
            fileRefsArr = typeof it.file_refs === 'string' ? JSON.parse(it.file_refs || '[]') : (it.file_refs || []);
          } catch (_) {}
          const itemCloudId = specObj.cloudId || (fileRefsArr.length > 0 ? fileRefsArr[0] : undefined) || (b.files && b.files[0]?.cloudId);
          if (itemCloudId) {
            specObj.cloudId = itemCloudId;
          }
          if (!Array.isArray(specObj.files) || specObj.files.length === 0) {
            const targetIds = new Set(
              [specObj.fileId, specObj.cloudId, ...fileRefsArr].filter(Boolean).map(String)
            );
            if (targetIds.size > 0 && Array.isArray(b.files)) {
              specObj.files = b.files.filter(f =>
                targetIds.has(String(f?.id || '')) || targetIds.has(String(f?.cloudId || ''))
              );
            } else {
              specObj.files = [];
            }
          }
          if (fileRefsArr.length > 0 && (!Array.isArray(specObj.fileRefs) || specObj.fileRefs.length === 0)) {
            specObj.fileRefs = fileRefsArr;
          }
          const matchingTyped = (b.typedItems || []).find(t => t.id === it.id);
          const printInstructions = it.printInstructions || it.print_instructions || matchingTyped?.printInstructions || specObj.printInstructions || '';
          const explicitItemPaper = String(specObj?.paper || specObj?.size || '').toLowerCase();
          const isExplicitA4 = explicitItemPaper === 'a4' && String(specObj?.size || '').toLowerCase() !== 'passport' && String(specObj?.photoSize || '').toLowerCase() !== 'passport';
          const isPassportSpec = !isExplicitA4 && (
            String(specObj?.size || '').toLowerCase() === 'passport' ||
            String(specObj?.photoSize || '').toLowerCase() === 'passport' ||
            String(specObj?.photoLayout || specObj?.layout || '').toLowerCase().includes('passport') ||
            (Array.isArray(specObj?.files) && specObj.files.some(f => {
              const fp = String(f?.settings?.paper || f?.paper || '').toLowerCase();
              const fl = String(f?.photoLayout || f?.settings?.photoLayout || f?.settings?.photoSize || '').toLowerCase();
              return fp !== 'a4' && fl.includes('passport');
            }))
          );
          const is4x6Spec = isPassportSpec || (
            !isExplicitA4 && (
              explicitItemPaper === '4x6' ||
              String(specObj?.photoLayout || '').toLowerCase().includes('4x6') ||
              String(specObj?.photoLayout || '').toLowerCase().includes('4×6') ||
              (Array.isArray(specObj?.files) && specObj.files.some(f => String(f?.settings?.paper || f?.paper || '').toLowerCase() === '4x6'))
            )
          );
          items.push({
            id: it.id,
            orderId: o.id,
            order_id: o.id,
            orderNumber: orderObj.orderNumber,
            order_number: orderObj.orderNumber,
            pickup_code: orderObj.pickupCode,
            pickupCode: orderObj.pickupCode,
            cloudId: itemCloudId,
            cloud_id: itemCloudId,
            file_refs: fileRefsArr,
            kind: it.kind,
            type: it.kind,
            title: it.kind === 'report' ? 'Report Upload' : it.kind.includes('colour') ? 'Colour Document' : (it.kind.includes('photo') ? (isPassportSpec ? 'Passport Photo (4×6)' : (is4x6Spec ? '4×6 Photo Print' : 'A4 Photo Print')) : (it.kind.includes('bw') ? 'B&W Document' : 'Document')),
            quantity: 1,
            price: Number(it.price || 0),
            order_total: orderObj.total,
            orderTotal: orderObj.total,
            status: it.status,
            payment_status: computePaymentStatus(o),
            utrNumber: o.utrNumber || b?.upilerify?.utrNumber || null,
            utr: o.utrNumber || b?.upilerify?.utrNumber || null,
            pages_done: 0,
            pages_total: 1,
            created_at: new Date(orderObj.createdAt * 1000).toISOString(),
            specifications: specObj,
            payload: specObj,
            printInstructions: printInstructions,
            print_instructions: printInstructions
          });
        }
      } else {
        if (['ready', 'printed', 'completed', 'processing', 'printing'].includes(o.status)) {
          continue; // Already printed/processing orders do not clutter the active workbench queue
        }
        // Fallback to typedItems in basket
        const typed = b.typedItems || [];
        for (const item of typed) {
          const specObj = item.specifications || {};
          const matchingFile = (b.files || []).find(f => f.id === specObj.fileId);
          const itemCloudId = matchingFile?.cloudId || specObj.cloudId || (b.files && b.files[0]?.cloudId);
          if (itemCloudId) {
            specObj.cloudId = itemCloudId;
          }
          if (!Array.isArray(specObj.files) || specObj.files.length === 0) {
            specObj.files = b.files || [];
          }
          const fallbackRefs = Array.isArray(specObj.fileRefs) && specObj.fileRefs.length > 0
            ? specObj.fileRefs
            : (Array.isArray(specObj.files) ? specObj.files.map(f => f.cloudId).filter(Boolean) : (itemCloudId ? [itemCloudId] : []));
          items.push({
            id: item.id || `${o.id}_${item.type || 'doc'}`,
            orderId: o.id,
            order_id: o.id,
            orderNumber: orderObj.orderNumber,
            order_number: orderObj.orderNumber,
            pickup_code: orderObj.pickupCode,
            pickupCode: orderObj.pickupCode,
            cloudId: itemCloudId,
            cloud_id: itemCloudId,
            file_refs: fallbackRefs,
            kind: item.type,
            type: item.type,
            title: item.title,
            quantity: item.quantity || 1,
            price: item.computedPricing?.lineTotal || 0,
            order_total: orderObj.total,
            orderTotal: orderObj.total,
            status: (o.status === 'cash_collected' || o.status === 'upi_claimed') ? 'ready_to_print' : (o.status === 'pending_cash' ? 'preparing' : 'waiting_payment'),
            payment_status: computePaymentStatus(o),
            utrNumber: o.utrNumber || b?.upilerify?.utrNumber || null,
            utr: o.utrNumber || b?.upilerify?.utrNumber || null,
            pages_done: 0,
            pages_total: 1,
            created_at: new Date(orderObj.createdAt * 1000).toISOString(),
            specifications: specObj,
            payload: specObj,
            printInstructions: item.printInstructions || ''
          });
        }
      }
    }

    // 4. Fetch recently printed items
    if (zcql) {
      try {
        const printedRows = await zcql.executeZCQLQuery(
          `SELECT id, order_id, kind, status, payload, price, printed_at, delete_after FROM order_items WHERE printed_at >= ${deleteCutoff} ORDER BY printed_at DESC LIMIT 20`
        );
        const missingOrderIds = [];
        for (const pr of (printedRows || [])) {
          const item = pr.order_items;
          if (item?.order_id && !ordersMap.has(item.order_id) && !memOrders.has(item.order_id)) {
            missingOrderIds.push(`'${item.order_id}'`);
          }
        }
        const fetchedOrderNumbers = new Map();
        if (missingOrderIds.length > 0) {
          try {
            const ordRows = await zcql.executeZCQLQuery(
              `SELECT id, order_number FROM orders WHERE id IN (${missingOrderIds.join(',')})`
            );
            for (const or of (ordRows || [])) {
              if (or.orders?.id) {
                fetchedOrderNumbers.set(or.orders.id, Number(or.orders.order_number || 0));
              }
            }
          } catch (_) {}
        }

        for (const pr of (printedRows || [])) {
          const item = pr.order_items;
          const ord = ordersMap.get(item.order_id) || memOrders.get(item.order_id);
          const resolvedNumber = Number(ord?.order_number || fetchedOrderNumbers.get(item.order_id) || 0);
          recentlyPrinted.push({
            itemId: item.id,
            item_id: item.id,
            orderId: item.order_id,
            order_id: item.order_id,
            orderNumber: resolvedNumber,
            order_number: resolvedNumber,
            pickup_code: '',
            kind: item.kind,
            printedAt: Number(item.printed_at),
            printed_at: new Date(item.printed_at * 1000).toISOString(),
            expiresAt: Number(item.delete_after || item.printed_at + 300),
            delete_after: new Date((item.delete_after || item.printed_at + 300) * 1000).toISOString()
          });
        }
      } catch (_) {}
    }

    // Merge in-memory printed items
    for (const it of memOrderItems.values()) {
      if (it.status === 'printed' && it.printed_at && it.printed_at >= deleteCutoff) {
        if (!recentlyPrinted.some(rp => rp.itemId === it.id || rp.item_id === it.id)) {
          const ord = ordersMap.get(it.order_id) || memOrders.get(it.order_id);
          let b = {};
          try { b = typeof ord?.basket === 'string' ? JSON.parse(ord.basket || '{}') : (ord?.basket || {}); } catch (_) {}
          const resolvedNumber = Number(ord?.order_number || 0);
          recentlyPrinted.push({
            itemId: it.id,
            item_id: it.id,
            orderId: it.order_id,
            order_id: it.order_id,
            orderNumber: resolvedNumber,
            order_number: resolvedNumber,
            pickup_code: b.pickupCode || '',
            kind: it.kind,
            printedAt: Number(it.printed_at),
            printed_at: new Date(it.printed_at * 1000).toISOString(),
            expiresAt: Number(it.delete_after || it.printed_at + 300),
            delete_after: new Date((it.delete_after || it.printed_at + 300) * 1000).toISOString()
          });
        }
      }
    }

    // 5. Today aggregations & counters
    let todayCollected = 0;
    let todayOrdersCount = 0;
    let todayCash = 0;
    let todayUpi = 0;
    let todayPages = 0;

    for (const o of memOrders.values()) {
      if (['cash_collected', 'upi_claimed', 'processing', 'printing', 'ready', 'completed'].includes(o.status)) {
        todayOrdersCount++;
        const tot = Number(o.total || 0);
        todayCollected += tot;
        if (o.status === 'cash_collected') todayCash += tot;
        else todayUpi += tot;
        try {
          const b = typeof o.basket === 'string' ? JSON.parse(o.basket || '{}') : (o.basket || {});
          for (const f of (b.files || [])) {
            todayPages += Number(f.pages || 1) * Number(f.settings?.copies || 1);
          }
        } catch (_) {}
      }
    }

    const counters = {
      waiting: items.filter(it => it.status === 'ready_to_print' || it.status === 'preparing').length,
      cashToCollect: orders.filter(o => o.status === 'pending_cash').length,
      upiToVerify: orders.filter(o => o.status === 'upi_claimed').length,
      printedToday: todayOrdersCount,
      collectedToday: todayCollected
    };

    const today = {
      collected: todayCollected,
      orders: todayOrdersCount,
      pages: todayPages,
      cash: todayCash,
      online: todayUpi,
      averageWait: '5m 12s'
    };

    const payload = {
      timestamp: now,
      serverTime: Date.now(),
      shop,
      open: shop.open,
      announcement: shop.announcement,
      rates: shop.rates,
      printers,
      orders,
      items,
      recentlyPrinted,
      counters,
      today
    };

    // ETag calculation based on business state
    const stateFingerprint = JSON.stringify({
      open: shop.open,
      announcement: shop.announcement,
      rates: shop.rates,
      printer_mapping: shop.printer_mapping,
      printers,
      orders,
      items,
      recentlyPrinted,
      counters,
      today
    });
    const etag = '"' + crypto.createHash('md5').update(stateFingerprint).digest('hex') + '"';
    const cachedPayload = { ...payload, etag };

    if (!includeTest && global.__printbk_setCachedQueue) {
      await global.__printbk_setCachedQueue(catalystApp, cachedPayload, 1);
    }

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');

    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch live feed: ' + err.message });
  }
});

/* ─── 3. STAFF ACTIONS ───────────────────────────────────────────── */

// A. Collect Cash (Allowed only when pending_cash)
router.post('/orders/:id/collect-cash', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const orderId = req.params.id;
    const now = nowSec();

    let o = null;
    if (zcql) {
      const rows = await zcql.executeZCQLQuery(`SELECT id, order_number, status, basket, total FROM orders WHERE id = '${esc(orderId)}' OR order_number = ${Number(orderId) || 0}`).catch(() => null);
      if (rows && rows.length > 0) o = rows[0].orders;
    }
    if (!o) o = memOrders.get(orderId);
    if (!o && !isNaN(Number(orderId))) {
      for (const ord of memOrders.values()) {
        if (ord.order_number === Number(orderId)) { o = ord; break; }
      }
    }
    if (!o) return res.status(404).json({ error: 'Order not found' });

    const primaryOrderId = o.id || orderId;

    if (o.status !== 'pending_cash') {
      return res.status(409).json({ error: `Cannot collect cash: order is in status '${o.status}'` });
    }

    // Save undo action snapshot
    const actionId = crypto.randomUUID();
    const undoPayload = JSON.stringify({ orderId: primaryOrderId, previousStatus: 'pending_cash' });
    const expiresAt = now + 5; // 5 seconds undo window

    memStaffActions.set(actionId, {
      id: actionId,
      action_type: 'collect_cash',
      order_id: primaryOrderId,
      payload: undoPayload,
      expires_at: expiresAt,
      undone: false,
      created_at: now
    });

    if (zcql) {
      await zcql.executeZCQLQuery(
        `INSERT INTO staff_actions (id, action_type, order_id, payload, expires_at, undone, created_at) VALUES ('${actionId}', 'collect_cash', '${esc(primaryOrderId)}', '${esc(undoPayload)}', ${expiresAt}, false, ${now})`
      ).catch(() => {});
      await zcql.executeZCQLQuery(
        `UPDATE orders SET status = 'cash_collected', payment_status = 'cash_collected', confirmed_by = 'staff', confirmed_at = ${now}, updated_at = ${now} WHERE id = '${esc(primaryOrderId)}' OR order_number = ${Number(o.order_number) || 0}`
      ).catch(async () => {
        await zcql.executeZCQLQuery(
          `UPDATE orders SET status = 'cash_collected', confirmed_by = 'staff', confirmed_at = ${now}, updated_at = ${now} WHERE id = '${esc(primaryOrderId)}' OR order_number = ${Number(o.order_number) || 0}`
        ).catch(() => {});
      });
      await zcql.executeZCQLQuery(
        `UPDATE order_items SET status = 'ready_to_print' WHERE (order_id = '${esc(primaryOrderId)}' OR order_id = '${esc(orderId)}') AND (status = 'waiting_payment' OR status = 'preparing')`
      ).catch(() => {});
    }

    o.status = 'cash_collected';
    o.payment_status = 'cash_collected';
    o.confirmed_by = 'staff';
    o.confirmed_at = now;
    o.updated_at = now;
    memOrders.set(primaryOrderId, o);
    memOrders.set(orderId, o);

    for (const it of memOrderItems.values()) {
      if ((it.order_id === primaryOrderId || it.order_id === orderId) && (it.status === 'waiting_payment' || it.status === 'preparing')) {
        it.status = 'ready_to_print';
      }
    }

    await recordAudit(zcql, {
      orderId,
      actorType: 'staff',
      actorLabel: req.staffDevice.label,
      action: 'collect_cash',
      fromStatus: 'pending_cash',
      toStatus: 'cash_collected'
    });

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp, 'all');
    }
    if (global.__printbk_epochs) {
      global.__printbk_epochs._loadedConfigAt = now;
    }

    res.json({ ok: true, orderId, status: 'cash_collected', actionId });
  } catch (err) {
    res.status(500).json({ error: 'Failed to collect cash: ' + err.message });
  }
});

// B. Approve & Print Item (Allowed only when order is paid/verified)
router.post(['/items/:id/approve-print', '/items/:id/approve', '/orders/:id/approve', '/orders/:id/approve-print'], async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    let itemId = req.params.id;
    const now = nowSec();

    let orderId = req.body?.orderId;
    let order = null;

    // Check if the provided ID is an order ID or order number directly
    let directOrder = memOrders.get(itemId);
    if (!directOrder && !isNaN(Number(itemId))) {
      for (const ord of memOrders.values()) {
        if (ord.order_number === Number(itemId)) { directOrder = ord; break; }
      }
    }
    if (!directOrder && zcql) {
      try {
        const orderRows = await zcql.executeZCQLQuery(`SELECT id, order_number, status, payment_status, basket FROM orders WHERE id = '${esc(itemId)}' OR order_number = ${Number(itemId) || 0}`).catch(() => null);
        if (orderRows && orderRows.length > 0) directOrder = orderRows[0].orders;
      } catch (_) {}
    }

    if (directOrder) {
      orderId = directOrder.id;
      order = directOrder;
      let b = {};
      try { b = typeof directOrder.basket === 'string' ? JSON.parse(directOrder.basket || '{}') : (directOrder.basket || {}); } catch (_) {}
      if (b.typedItems && b.typedItems.length > 0) {
        itemId = b.typedItems[0].id;
      }
    }

    let itemRecord = memOrderItems.get(itemId);
    if (!itemRecord && zcql) {
      try {
        const itemRows = await zcql.executeZCQLQuery(`SELECT id, order_id, kind, status FROM order_items WHERE id = '${esc(itemId)}'`);
        if (itemRows && itemRows.length > 0) {
          itemRecord = itemRows[0].order_items;
        }
      } catch (_) {}
    }

    if (!orderId) {
      orderId = req.body?.orderId || itemRecord?.order_id;
    }
    let itemStatus = itemRecord?.status || 'ready_to_print';
    let kind = itemRecord?.kind || 'document_bw';

    const activeStaleCutoff = now - 45;
    let hasLiveActiveJob = false;
    for (const pj of memPrintJobs.values()) {
      if ((pj.item_id === itemId || pj.itemId === itemId) && ['queued', 'sending', 'printing'].includes(pj.status)) {
        if (Number(pj.updated_at || pj.created_at || 0) >= activeStaleCutoff) {
          hasLiveActiveJob = true;
          break;
        }
      }
    }
    if (!hasLiveActiveJob && zcql) {
      try {
        const dbJobs = await zcql.executeZCQLQuery(
          `SELECT id, status, updated_at, created_at FROM print_jobs WHERE item_id = '${esc(itemId)}' AND status IN ('queued', 'sending', 'printing') LIMIT 5`
        );
        for (const r of (dbJobs || [])) {
          const pj = r.print_jobs;
          if (Number(pj.updated_at || pj.created_at || 0) >= activeStaleCutoff) {
            hasLiveActiveJob = true;
            break;
          }
        }
      } catch (_) {}
    }
    if (['printed', 'done', 'cancelled', 'rejected'].includes(String(itemStatus).toLowerCase()) || (['sending', 'printing'].includes(itemStatus) && hasLiveActiveJob)) {
      return res.status(409).json({ error: `Item is already in status '${itemStatus}'` });
    }

    if (!orderId && zcql) {
      try {
        const activeOrderRows = await zcql.executeZCQLQuery(
          `SELECT id, order_number, status, basket FROM orders WHERE status IN ('pending_cash', 'upi_claimed', 'cash_collected', 'processing', 'printing') ORDER BY created_at DESC LIMIT 50`
        );
        for (const r of (activeOrderRows || [])) {
          try {
            const b = typeof r.orders.basket === 'string' ? JSON.parse(r.orders.basket || '{}') : (r.orders.basket || {});
            if (b.typedItems && b.typedItems.some(it => it.id === itemId)) {
              orderId = r.orders.id;
              order = r.orders;
              break;
            }
          } catch (_) {}
        }
      } catch (_) {}
    }

    if (!orderId) {
      for (const [oid, o] of memOrders) {
        try {
          const b = typeof o.basket === 'string' ? JSON.parse(o.basket || '{}') : (o.basket || {});
          if (b.typedItems && b.typedItems.some(it => it.id === itemId)) {
            orderId = oid;
            order = o;
            break;
          }
        } catch (_) {}
      }
    }

    if (!orderId) {
      return res.status(400).json({ error: 'Order ID is required to verify payment' });
    }

    if (!order) {
      let oRecord = memOrders.get(orderId);
      if (!oRecord && zcql) {
        const orderRows = await zcql.executeZCQLQuery(`SELECT id, order_number, status, basket FROM orders WHERE id = '${esc(orderId)}' OR order_number = ${Number(orderId) || 0}`).catch(() => null);
        if (orderRows && orderRows.length > 0) oRecord = orderRows[0].orders;
      }
      if (!oRecord && !isNaN(Number(orderId))) {
        for (const ord of memOrders.values()) {
          if (ord.order_number === Number(orderId)) { oRecord = ord; break; }
        }
      }
      order = oRecord;
    }

    if (!order) return res.status(404).json({ error: 'Order not found' });

    const isPaid = ['cash_collected', 'upi_claimed', 'paid', 'PAID', 'UNDER_REVIEW', 'processing', 'printing'].includes(order.status);
    if (!isPaid) {
      if (order.status === 'pending_cash') {
        order.status = 'cash_collected';
        order.payment_status = 'cash_collected';
        if (zcql) {
          await zcql.executeZCQLQuery(`UPDATE orders SET status = 'cash_collected', payment_status = 'cash_collected', updated_at = ${now} WHERE id = '${esc(orderId)}'`).catch(() => {});
        }
        await recordAudit(zcql, { orderId, itemId, action: 'cash_collected_and_approved', fromStatus: 'pending_cash', toStatus: 'cash_collected' });
      } else if (['upi_started', 'pending_payment', 'PENDING', 'UNDER_REVIEW'].includes(order.status)) {
        order.status = 'upi_claimed';
        order.payment_status = 'upi_claimed';
        if (zcql) {
          await zcql.executeZCQLQuery(`UPDATE orders SET status = 'upi_claimed', payment_status = 'upi_claimed', updated_at = ${now} WHERE id = '${esc(orderId)}'`).catch(() => {});
        }
        await recordAudit(zcql, { orderId, itemId, action: 'upi_verified_and_approved', fromStatus: order.status, toStatus: 'upi_claimed' });
      } else {
        return res.status(409).json({ error: 'Cannot print: payment has not been collected or verified' });
      }
    }

    // Gather all items for this order so ONE click approves and queues ALL files
    const orderItemsMap = new Map();

    // 1. From memory
    for (const [id, it] of memOrderItems) {
      if (it.order_id === orderId) {
        orderItemsMap.set(id, it);
      }
    }

    // 2. From database
    if (zcql) {
      try {
        const itemRows = await zcql.executeZCQLQuery(
          `SELECT id, order_id, kind, status, payload, price, file_refs, printer_role FROM order_items WHERE order_id = '${esc(orderId)}'`
        );
        for (const r of (itemRows || [])) {
          if (!orderItemsMap.has(r.order_items.id)) {
            orderItemsMap.set(r.order_items.id, r.order_items);
            memOrderItems.set(r.order_items.id, r.order_items);
          }
        }
      } catch (_) {}
    }

    // 3. Fallback from order basket typedItems ONLY for items not already in order_items
    // (POST /orders stores order_items with UUIDs while typedItems uses spec IDs, so deduplicate by fileId/cloudId/kind!)
    let b = {};
    try { b = typeof order.basket === 'string' ? JSON.parse(order.basket || '{}') : (order.basket || {}); } catch (_) {}
    const typedItems = Array.isArray(b.typedItems) ? b.typedItems : [];

    const existingSignatures = new Set();
    for (const ex of orderItemsMap.values()) {
      try {
        const ep = typeof ex.payload === 'string' ? JSON.parse(ex.payload || '{}') : (ex.payload || {});
        if (ep.cloudId) existingSignatures.add(`cid:${ep.cloudId}`);
        if (ep.fileId) existingSignatures.add(`fid:${ep.fileId}`);
        const refs = typeof ex.file_refs === 'string' ? JSON.parse(ex.file_refs || '[]') : (ex.file_refs || []);
        for (const rf of (Array.isArray(refs) ? refs : [])) {
          if (rf) existingSignatures.add(`ref:${rf}`);
        }
      } catch (_) {}
    }

    for (const matched of typedItems) {
      if (!matched.id) continue;
      if (orderItemsMap.has(matched.id)) continue;
      const mCid = matched.specifications?.cloudId || matched.cloudId;
      const mFid = matched.specifications?.fileId;
      if ((mCid && (existingSignatures.has(`cid:${mCid}`) || existingSignatures.has(`ref:${mCid}`))) ||
          (mFid && (existingSignatures.has(`fid:${mFid}`) || existingSignatures.has(`ref:${mFid}`))) ||
          (orderItemsMap.size > 0 && !mCid && !mFid)) {
        continue;
      }

      const fileRefList = mCid
        ? [mCid]
        : (mFid ? [mFid] : []);
      const newItem = {
        id: matched.id,
        order_id: orderId,
        order_number: order.order_number,
        kind: matched.type || 'document_bw',
        status: 'sending',
        payload: JSON.stringify(matched.specifications || {}),
        file_refs: JSON.stringify(fileRefList),
        printer_role: matched.type?.includes('photo') ? 'photo' : (matched.type?.includes('colour') ? 'colour' : 'bw')
      };
      orderItemsMap.set(matched.id, newItem);
      memOrderItems.set(matched.id, newItem);
      if (zcql) {
        const payloadStr = esc(newItem.payload);
        const fileRefsStr = esc(newItem.file_refs);
        await zcql.executeZCQLQuery(
          `INSERT INTO order_items (id, order_id, kind, status, payload, price, file_refs, printer_role, created_at) VALUES ('${matched.id}', '${orderId}', '${newItem.kind}', 'sending', '${payloadStr}', ${Number(matched.computedPricing?.lineTotal || 0)}, '${fileRefsStr}', '${newItem.printer_role}', ${now})`
        ).catch(() => {});
      }
    }

    if (itemRecord && !orderItemsMap.has(itemRecord.id)) {
      orderItemsMap.set(itemRecord.id, itemRecord);
    }

    const isPrintable = (k) => {
      const s = (k || '').toLowerCase();
      return s.startsWith('document') || s.includes('photo') || s.includes('bw') || s.includes('colour') || s.includes('color') || s === 'report';
    };

    const printableItems = Array.from(orderItemsMap.values()).filter(it => isPrintable(it.kind));
    if (printableItems.length === 0 && itemRecord) {
      printableItems.push(itemRecord);
    }

    const queuedJobs = [];
    const pendingPrintableItems = printableItems.filter(
      it => !['printed', 'done', 'sending', 'printing', 'cancelled', 'rejected'].includes(String(it.status || '').toLowerCase())
    );

    const analyzeItemMeta = (it) => {
      const itemKind = String(it.kind || 'document_bw').toLowerCase();
      const isPhoto = itemKind.includes('photo');
      const isReport = itemKind === 'report' || itemKind === 'reports';
      let itemColourFlag = itemKind.includes('colour') && !isPhoto;
      let isMixedSplit = false;
      let totalPagesCount = 1;
      let bwPagesInItem = 0;
      let colourPagesInItem = 0;
      let isPassportPhoto = false;
      let isBwPhoto = false;
      let itemPayload = {};
      try {
        const rawPayload = typeof it.payload === 'string' ? JSON.parse(it.payload || '{}') : (it.payload || {});
        itemPayload = rawPayload?.specifications ? { ...rawPayload.specifications, ...rawPayload } : rawPayload;
        const s = itemPayload.settings || itemPayload;
        const copies = Math.max(1, Number(s.copies || it.quantity || 1));
        const filesArr = Array.isArray(itemPayload.files) ? itemPayload.files : [];
        const explicitPaper = String(itemPayload.paper || s.paper || itemPayload.size || '').toLowerCase();
        const perFileColorModes = filesArr
          .map((f) => String(f?.settings?.colorMode || f?.colorMode || f?.colourMode || '').toLowerCase())
          .filter(Boolean);
        const itemColorMode = String(
          s.colorMode ||
          s.colourMode ||
          itemPayload.colorMode ||
          s.colorPlan?.mode ||
          (perFileColorModes.length === 1 ? perFileColorModes[0] : '') ||
          ''
        ).toLowerCase();

        isBwPhoto = isPhoto && (
          itemColorMode === 'bw' ||
          itemColorMode.includes('b&w') ||
          itemColorMode.includes('mono') ||
          itemColorMode.includes('gray') ||
          (Number(itemPayload.bwPagesCount || 0) > 0 && Number(itemPayload.colourPagesCount || 0) === 0) ||
          (perFileColorModes.length > 0 && perFileColorModes.every((cm) => cm === 'bw' || cm.includes('b&w') || cm.includes('mono') || cm.includes('gray')))
        );
        const isExplicitA4 = explicitPaper === 'a4' && String(itemPayload.size || '').toLowerCase() !== 'passport' && String(s.photoSize || '').toLowerCase() !== 'passport';
        isPassportPhoto = isPhoto && !isBwPhoto && !isExplicitA4 && (
          String(itemPayload.size || '').toLowerCase() === 'passport' ||
          String(s.photoSize || '').toLowerCase() === 'passport' ||
          String(itemPayload.photoLayout || s.photoLayout || s.layout || '').toLowerCase().includes('passport') ||
          filesArr.some((f) => {
            const fp = String(f?.settings?.paper || f?.paper || '').toLowerCase();
            const fl = String(f?.settings?.photoLayout || f?.photoLayout || f?.settings?.photoSize || f?.cropMeta?.layout || '').toLowerCase();
            return fp !== 'a4' && fl.includes('passport');
          })
        );

        let docPages = resolveSelectedPagesCount({ ...s, ...itemPayload });
        if (filesArr.length > 0 && !itemPayload.isMergedDocument) {
          docPages = filesArr.reduce((acc, f) => {
            const fc = Math.max(1, Number(f?.settings?.copies || f?.copies || 1));
            const fp = resolveSelectedPagesCount(f);
            return acc + fp * fc;
          }, 0);
          docPages = docPages > 0 ? docPages : Math.max(1, filesArr.length);
          totalPagesCount = filesArr.some(f => f?.settings?.copies || f?.copies) ? docPages : (docPages * copies);
        } else if (docPages > 0) {
          totalPagesCount = docPages * copies;
        } else {
          totalPagesCount = copies;
        }

        if (isReport || !isPhoto) {
          const hasColourFiles = filesArr.some((f) => {
            const fm = String(f?.settings?.colorMode || f?.colorMode || f?.colourMode || '').toLowerCase();
            const fcp = Number(f?.colourPagesCount || f?.settings?.colourPagesCount || 0);
            const fPlanLen = Array.isArray(f?.settings?.colorPlan?.colorPages) ? f.settings.colorPlan.colorPages.length : 0;
            return fm === 'colour' || fm === 'color' || fm === 'all' || fcp > 0 || (fm === 'custom' && fPlanLen > 0);
          });
          const hasBwFiles = filesArr.some((f) => {
            const fm = String(f?.settings?.colorMode || f?.colorMode || f?.colourMode || '').toLowerCase();
            const fbp = Number(f?.bwPagesCount || f?.settings?.bwPagesCount || 0);
            const fcp = Number(f?.colourPagesCount || f?.settings?.colourPagesCount || 0);
            return fm === 'bw' || fbp > 0 || (fm === 'custom' && resolveSelectedPagesCount(f) > fcp);
          });

          const colCnt = Number(itemPayload.colourPagesCount || 0);
          const bwCnt = Number(itemPayload.bwPagesCount || 0);
          if (isReport) {
            if ((hasColourFiles && hasBwFiles) || (colCnt > 0 && bwCnt > 0)) {
              isMixedSplit = true;
              itemColourFlag = true;
            } else if (hasColourFiles || colCnt > 0 || itemColorMode === 'colour' || itemColorMode === 'color') {
              itemColourFlag = true;
            } else {
              itemColourFlag = false;
            }
          } else if (itemColourFlag) {
            if (colCnt > 0 && bwCnt > 0) isMixedSplit = true;
          }
          if (isMixedSplit) {
            bwPagesInItem = bwCnt > 0 ? bwCnt : Math.max(0, totalPagesCount - colCnt);
            colourPagesInItem = colCnt;
          } else if (itemColourFlag) {
            colourPagesInItem = totalPagesCount;
          } else {
            bwPagesInItem = totalPagesCount;
          }
        }
      } catch (_) {}

      return {
        itemToPrint: it,
        itemKind,
        isPhoto,
        isReport,
        itemColourFlag,
        isMixedSplit,
        totalPagesCount,
        bwPagesInItem,
        colourPagesInItem,
        isPassportPhoto,
        isBwPhoto,
        itemPayload,
      };
    };

    const analyzedItems = pendingPrintableItems.map(analyzeItemMeta);
    // Same-order consolidation: if ANY item in this order has >10p for B&W (or >10p for Colour),
    // send ALL items of that color family in this order to the >10p printer (strictly keeping B&W->B&W and Colour->Colour).
    const orderHasBwOver10 = analyzedItems.some(a => !a.isPhoto && a.bwPagesInItem > 10);
    const orderHasColourOver10 = analyzedItems.some(a => !a.isPhoto && a.colourPagesInItem > 10);

    for (const meta of analyzedItems) {
      const {
        itemToPrint,
        itemKind,
        isPhoto,
        itemColourFlag,
        isMixedSplit,
        totalPagesCount,
        isPassportPhoto,
        isBwPhoto,
      } = meta;

      const cleanPrinter = (name) => {
        const s = String(name || '').trim();
        const lower = s.toLowerCase();
        if (!s || ['none', 'null', 'undefined', 'unassigned', 'bw', 'bw_small', 'photo_bw', 'colour', 'colour_small', 'color', 'photo', 'passport_photo', 'both', 'default printer', 'b&w printer', 'bw printer', 'colour printer', 'color printer', 'photo printer', 'no b&w printer', 'no bw printer', 'no colour printer', 'no color printer', 'no photo printer'].includes(lower)) {
          return '';
        }
        return s;
      };

      const effectiveItemRole = isBwPhoto ? 'bw' : (isPassportPhoto ? 'passport_photo' : (isPhoto ? 'photo' : (isMixedSplit ? 'both' : (itemColourFlag ? 'colour' : 'bw'))));

      let itemTargetPrinter = cleanPrinter(req.body?.targetPrinter || req.body?.printerName || '');
      let authoritativeMapping = {};
      if (!isMixedSplit) {
        const memShop = global.__printbk_shop_settings || {};
        const memInfo = typeof memShop.shop_info === 'string' ? JSON.parse(memShop.shop_info || '{}') : (memShop.shop_info || {});
        let dbInfo = {};
        let dbUpdated = 0;
        if (zcql) {
          try {
            const sRows = await zcql.executeZCQLQuery(`SELECT shop_info, updated_at FROM shop_settings WHERE id = 'default' LIMIT 1`);
            if (sRows && sRows.length > 0) {
              dbUpdated = Number(sRows[0].shop_settings.updated_at || 0);
              dbInfo = typeof sRows[0].shop_settings.shop_info === 'string' ? JSON.parse(sRows[0].shop_settings.shop_info || '{}') : (sRows[0].shop_settings.shop_info || {});
            }
          } catch (_) {}
        }
        const memUpdated = Number(memShop.updated_at || 0);
        const authoritativeInfo = (memUpdated > dbUpdated) ? memInfo : (Object.keys(dbInfo).length > 0 ? dbInfo : memInfo);
        const staffDeviceKey = String(req.body?.device_id || req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
        const perDeviceMap = (staffDeviceKey && authoritativeInfo.printer_mappings_by_device?.[staffDeviceKey]) || {};
        const reqMapping = (req.body?.printerMapping && typeof req.body.printerMapping === 'object') ? req.body.printerMapping : {};
        authoritativeMapping = {
          ...(authoritativeInfo.printer_mapping || {}),
          ...perDeviceMap,
          ...reqMapping
        };
      }

      if (!itemTargetPrinter && !isMixedSplit) {
        const bwBig = cleanPrinter(authoritativeMapping.bw);
        const bwSmall = cleanPrinter(authoritativeMapping.bw_small);
        const colBig = cleanPrinter(authoritativeMapping.colour);
        const colSmall = cleanPrinter(authoritativeMapping.colour_small);
        const photoPrn = cleanPrinter(authoritativeMapping.photo);
        const photoBwPrn = cleanPrinter(authoritativeMapping.photo_bw);
        const passportPrn = cleanPrinter(authoritativeMapping.passport_photo);

        const isSmallBw = !orderHasBwOver10 && totalPagesCount <= 10;
        const isSmallColour = !orderHasColourOver10 && totalPagesCount <= 10;
        if (isBwPhoto) {
          itemTargetPrinter = photoBwPrn || (isSmallBw && bwSmall ? bwSmall : '') || bwBig || bwSmall;
        } else if (isPassportPhoto) {
          itemTargetPrinter = passportPrn || photoPrn || (totalPagesCount <= 10 && colSmall ? colSmall : '') || colBig || colSmall;
        } else if (isPhoto) {
          itemTargetPrinter = photoPrn || (totalPagesCount <= 10 && colSmall ? colSmall : '') || colBig || colSmall;
        } else if (itemColourFlag) {
          itemTargetPrinter = (isSmallColour && colSmall) ? colSmall : (colBig || colSmall);
        } else {
          itemTargetPrinter = (isSmallBw && bwSmall) ? bwSmall : (bwBig || bwSmall);
        }
      }

      const bwAssignedSet = new Set([authoritativeMapping.bw, authoritativeMapping.bw_small, authoritativeMapping.photo_bw].map(cleanPrinter).filter(Boolean).map(s => s.toLowerCase()));
      const colourAssignedSet = new Set([authoritativeMapping.colour, authoritativeMapping.colour_small, authoritativeMapping.photo, authoritativeMapping.passport_photo].map(cleanPrinter).filter(Boolean).map(s => s.toLowerCase()));
      const printerFitsColorFamily = (name, role) => {
        const lowName = String(name || '').toLowerCase();
        const r = String(role || '').toLowerCase();
        if (isBwPhoto || (!isPhoto && !itemColourFlag)) {
          if (colourAssignedSet.has(lowName) && !bwAssignedSet.has(lowName)) return false;
          return r === 'bw' || r === 'bw_small' || r === 'both';
        }
        if (bwAssignedSet.has(lowName) && !colourAssignedSet.has(lowName)) return false;
        if (isPhoto) return r === 'photo' || r === 'passport_photo' || r === 'colour' || r === 'colour_small' || r === 'both';
        return r === 'colour' || r === 'colour_small' || r === 'both';
      };

      if (!itemTargetPrinter && !isMixedSplit && zcql) {
        try {
          const pRows = await zcql.executeZCQLQuery(`SELECT name, role FROM printers WHERE role = '${effectiveItemRole}' OR role = 'both' ORDER BY online DESC LIMIT 10`);
          const fit = (pRows || []).find(r => printerFitsColorFamily(r.printers.name, r.printers.role));
          if (fit) itemTargetPrinter = cleanPrinter(fit.printers.name);
        } catch (_) {}
      }
      if (!itemTargetPrinter && !isMixedSplit && global.__printbk_printers) {
        for (const [pName, p] of global.__printbk_printers) {
          const candidate = cleanPrinter(p.name || pName);
          if (!candidate) continue;
          if (printerFitsColorFamily(candidate, p.role)) {
            itemTargetPrinter = candidate;
            break;
          }
        }
      }
      // Leave empty if no printer is mapped or reported so local PC agent resolves directly from real Windows spooler queues
      if (!itemTargetPrinter) {
        itemTargetPrinter = '';
      }

      const approvingCounterId = String(req.staffDevice?.counterId || req.body?.counterId || req.headers?.['x-counter-id'] || '').trim();
      const approvingStaffDeviceId = String(req.body?.device_id || req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
      const printerRec = itemTargetPrinter && global.__printbk_printers ? global.__printbk_printers.get(itemTargetPrinter) : null;
      const approvingCounterOwnsPrinter = Boolean(
        approvingCounterId && printerRec && (
          printerRec.ownersByCounter?.[approvingCounterId] ||
          printerRec.ownerCounterId === approvingCounterId
        )
      );
      let targetCounterId = approvingCounterId;
      let targetAgentId = approvingCounterId ? (global.__printbk_paired_counters?.get(approvingCounterId)?.agent_device_id || '') : '';
      if (printerRec && !approvingCounterOwnsPrinter) {
        const ownerC = String(printerRec.ownerCounterId || '').trim();
        const ownerFresh = now - Number(printerRec.last_seen || 0) < 90;
        if (ownerC && ownerC !== approvingCounterId && ownerFresh) {
          targetCounterId = ownerC;
          targetAgentId = printerRec.ownerAgentId || '';
        } else if (!targetCounterId && printerRec.ownerAgentId) {
          targetAgentId = printerRec.ownerAgentId;
        }
      }

      const printJobId = crypto.randomUUID();
      const jobRecord = {
        id: printJobId,
        item_id: itemToPrint.id,
        itemId: itemToPrint.id,
        attempt: 1,
        status: 'queued',
        pages_done: 0,
        pages_total: 1,
        printer: itemTargetPrinter,
        forceMainBw: orderHasBwOver10,
        forceMainColour: orderHasColourOver10,
        targetCounterId,
        targetAgentId,
        targetStaffDeviceId: approvingStaffDeviceId,
        created_at: now,
        updated_at: now
      };

      memPrintJobs.set(printJobId, jobRecord);
      itemToPrint.status = 'sending';
      itemToPrint._localUpdatedAt = now;
      memOrderItems.set(itemToPrint.id, itemToPrint);
      if (global.__printbk_epochs) {
        global.__printbk_epochs._jobsDirty = true;
      }

      if (zcql) {
        await Promise.all([
          zcql.executeZCQLQuery(
            `INSERT INTO print_jobs (id, item_id, attempt, status, pages_done, pages_total, printer, created_at, updated_at) VALUES ('${printJobId}', '${esc(itemToPrint.id)}', 1, 'queued', 0, 1, '${esc(itemTargetPrinter)}', ${now}, ${now})`
          ).catch(() => {}),
          (async () => {
            try {
              const existingItem = await zcql.executeZCQLQuery(`SELECT id FROM order_items WHERE id = '${esc(itemToPrint.id)}' LIMIT 1`);
              if (existingItem && existingItem.length > 0) {
                await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'sending' WHERE id = '${esc(itemToPrint.id)}'`);
              } else {
                const payloadDb = esc(typeof itemToPrint.payload === 'string' ? itemToPrint.payload : JSON.stringify(itemToPrint.payload || {}));
                const refsDb = esc(typeof itemToPrint.file_refs === 'string' ? itemToPrint.file_refs : JSON.stringify(itemToPrint.file_refs || []));
                await zcql.executeZCQLQuery(
                  `INSERT INTO order_items (id, order_id, kind, status, payload, price, file_refs, printer_role, created_at) VALUES ('${esc(itemToPrint.id)}', '${esc(orderId)}', '${esc(itemKind)}', 'sending', '${payloadDb}', ${Number(itemToPrint.price || 0)}, '${refsDb}', '${esc(effectiveItemRole)}', ${now})`
                );
              }
            } catch (_) {}
          })()
        ]);
      }

      queuedJobs.push({ printJobId, itemId: itemToPrint.id, printer: itemTargetPrinter });
    }

    const isUpiOrder = order.status === 'upi_claimed' || (order.basket && (order.basket.payment === 'upi' || order.basket.paymentMethod === 'upi'));
    const targetPaymentStatus = isUpiOrder ? 'paid_verified' : (order.payment_status || 'paid_verified');
    order.status = 'processing';
    order.payment_status = targetPaymentStatus;
    order.updated_at = now;

    if (zcql) {
      await zcql.executeZCQLQuery(
        `UPDATE orders SET status = 'processing', payment_status = '${targetPaymentStatus}', updated_at = ${now} WHERE id = '${esc(orderId)}'`
      ).catch(async () => {
        await zcql.executeZCQLQuery(
          `UPDATE orders SET status = 'processing', updated_at = ${now} WHERE id = '${esc(orderId)}'`
        ).catch(() => {});
      });
    }

    await recordAudit(zcql, {
      orderId,
      itemId,
      actorType: 'staff',
      actorLabel: req.staffDevice.label,
      action: 'approve_print_batch',
      fromStatus: itemStatus,
      toStatus: 'sending',
      queuedCount: queuedJobs.length
    });

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp, 'all');
    }
    if (global.__printbk_epochs) {
      global.__printbk_epochs._loadedConfigAt = now;
    }

    res.json({
      ok: true,
      orderId,
      itemId,
      status: 'sending',
      queuedJobsCount: queuedJobs.length,
      queuedJobs,
      targetPrinter: queuedJobs[0]?.printer || 'Default Printer',
      printer: queuedJobs[0]?.printer || 'Default Printer'
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve print: ' + err.message });
  }
});

// C. Retry Print Item (Allowed when failed or stale sending)
router.post(['/items/:id/retry-print', '/items/:id/retry'], async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const itemId = req.params.id;
    const now = nowSec();

    let itemRecord = memOrderItems.get(itemId);
    if (!itemRecord && zcql) {
      try {
        const itemRows = await zcql.executeZCQLQuery(`SELECT id, order_id, status FROM order_items WHERE id = '${esc(itemId)}' LIMIT 1`);
        if (itemRows && itemRows.length > 0) {
          itemRecord = itemRows[0].order_items;
          memOrderItems.set(itemRecord.id, itemRecord);
        }
      } catch (_) {}
    }
    const isManualReprint = req.body?.manualReprint === true;
    const itemCurStatus = String(itemRecord?.status || '').toLowerCase();
    if (itemRecord && (['done', 'cancelled', 'rejected'].includes(itemCurStatus) || (itemCurStatus === 'printed' && !isManualReprint))) {
      return res.status(409).json({ error: `Cannot retry item already in status '${itemRecord.status}'` });
    }

    let prevJob = null;
    for (const pj of memPrintJobs.values()) {
      if ((pj.item_id === itemId || pj.itemId === itemId) && (!prevJob || Number(pj.created_at || 0) >= Number(prevJob.created_at || 0))) {
        prevJob = pj;
      }
    }
    if (!prevJob && zcql) {
      try {
        const pjRows = await zcql.executeZCQLQuery(
          `SELECT id, attempt, printer, created_at FROM print_jobs WHERE item_id = '${esc(itemId)}' ORDER BY created_at DESC LIMIT 1`
        );
        if (pjRows && pjRows.length > 0) prevJob = pjRows[0].print_jobs;
      } catch (_) {}
    }
    const retryCounterId = String(req.staffDevice?.counterId || req.body?.counterId || req.headers?.['x-counter-id'] || prevJob?.targetCounterId || '').trim();
    const retryPrinter = String(req.body?.targetPrinter || req.body?.printerName || prevJob?.printer || '').trim();
    const retryAgentId = retryCounterId
      ? (global.__printbk_paired_counters?.get(retryCounterId)?.agent_device_id || prevJob?.targetAgentId || '')
      : (prevJob?.targetAgentId || '');

    const printJobId = crypto.randomUUID();
    const nextAttempt = Number(prevJob?.attempt || 1) + 1;
    memPrintJobs.set(printJobId, {
      id: printJobId,
      item_id: itemId,
      itemId: itemId,
      attempt: nextAttempt,
      status: 'queued',
      pages_done: 0,
      pages_total: 1,
      printer: retryPrinter,
      targetCounterId: retryCounterId,
      targetAgentId: retryAgentId,
      targetStaffDeviceId: String(req.headers?.['x-staff-device-id'] || req.staffDevice?.id || prevJob?.targetStaffDeviceId || ''),
      manualReprint: isManualReprint,
      created_at: now,
      updated_at: now
    });
    if (global.__printbk_epochs) {
      global.__printbk_epochs._jobsDirty = true;
    }

    const it = memOrderItems.get(itemId);
    if (it) {
      it.status = 'sending';
      it._localUpdatedAt = now;
    }

    if (zcql) {
      await zcql.executeZCQLQuery(
        `INSERT INTO print_jobs (id, item_id, attempt, status, pages_done, pages_total, printer, created_at, updated_at) VALUES ('${printJobId}', '${esc(itemId)}', ${nextAttempt}, 'queued', 0, 1, '${esc(retryPrinter)}', ${now}, ${now})`
      ).catch(() => {});
      await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'sending' WHERE id = '${esc(itemId)}'`).catch(() => {});
    }

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp, 'all').catch(() => {});
    }

    res.json({ ok: true, itemId, status: 'sending', printJobId, printer: retryPrinter, targetCounterId: retryCounterId });
  } catch (err) {
    res.status(500).json({ error: 'Failed to retry print: ' + err.message });
  }
});

// D. Physical Service Done (Binding, Lamination, Scanning, Photocopy)
router.post('/items/:id/done', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const itemId = req.params.id;

    const it = memOrderItems.get(itemId);
    if (it) it.status = 'done';

    if (zcql) {
      await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'done' WHERE id = '${esc(itemId)}'`).catch(() => {});
    }

    res.json({ ok: true, itemId, status: 'done' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark service done: ' + err.message });
  }
});

// E. Send Quote for Custom Typing / Request
router.post('/items/:id/quote', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const itemId = req.params.id;
    const { amount = 0, quoteAmount = 0, notes = '' } = req.body;
    const finalAmount = Number(amount || quoteAmount);
    const now = nowSec();

    const it = memOrderItems.get(itemId);
    let orderId = it ? it.order_id : null;
    if (it) {
      it.status = 'quote_sent';
      it.price = finalAmount;
    }

    if (zcql) {
      try {
        await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'quote_sent', price = ${finalAmount} WHERE id = '${esc(itemId)}'`);
        const itemRows = await zcql.executeZCQLQuery(`SELECT order_id FROM order_items WHERE id = '${esc(itemId)}'`);
        if (itemRows && itemRows.length > 0) orderId = itemRows[0].order_items.order_id;
      } catch (_) {}
    }

    if (orderId) {
      const o = memOrders.get(orderId);
      if (o) {
        o.status = 'quote_sent';
        o.total = finalAmount;
        o.updated_at = now;
      }
      if (zcql) {
        await zcql.executeZCQLQuery(`UPDATE orders SET status = 'quote_sent', total = ${finalAmount}, updated_at = ${now} WHERE id = '${esc(orderId)}'`).catch(() => {});
      }
    }

    res.json({ ok: true, itemId, orderId, status: 'quote_sent', amount: finalAmount });
  } catch (err) {
    res.status(500).json({ error: 'Failed to send quote: ' + err.message });
  }
});

// F. Reject Order
router.post('/orders/:id/reject', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const orderId = req.params.id;
    const { reason = 'Order rejected by staff' } = req.body;
    const now = nowSec();

    let o = memOrders.get(orderId);
    if (!o && zcql) {
      const rows = await zcql.executeZCQLQuery(`SELECT id, status FROM orders WHERE id = '${esc(orderId)}'`).catch(() => null);
      if (rows && rows.length > 0) o = rows[0].orders;
    }
    if (!o) return res.status(404).json({ error: 'Order not found' });

    const previousStatus = o.status;
    o.status = 'rejected';
    o.updated_at = now;
    memOrders.set(orderId, o);

    const actionId = crypto.randomUUID();
    const undoPayload = JSON.stringify({ orderId, previousStatus });
    memStaffActions.set(actionId, {
      id: actionId,
      action_type: 'reject',
      order_id: orderId,
      payload: undoPayload,
      expires_at: now + 5,
      undone: false,
      created_at: now
    });

    if (zcql) {
      await zcql.executeZCQLQuery(
        `INSERT INTO staff_actions (id, action_type, order_id, payload, expires_at, undone, created_at) VALUES ('${actionId}', 'reject', '${esc(orderId)}', '${esc(undoPayload)}', ${now + 5}, false, ${now})`
      ).catch(() => {});
      await zcql.executeZCQLQuery(`UPDATE orders SET status = 'rejected', updated_at = ${now} WHERE id = '${esc(orderId)}'`).catch(() => {});
    }

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp, 'all');
    }
    if (global.__printbk_epochs) {
      global.__printbk_epochs._loadedConfigAt = now;
    }

    res.json({ ok: true, orderId, status: 'rejected', actionId });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reject order: ' + err.message });
  }
});

// G. 5-Second Undo Action
router.post(['/undo', '/actions/:id/undo'], async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const actionId = req.params.id || req.body?.actionId;
    if (!actionId) return res.status(400).json({ error: 'Action ID required' });
    const now = nowSec();

    let act = null;
    if (zcql) {
      const rows = await zcql.executeZCQLQuery(`SELECT * FROM staff_actions WHERE id = '${esc(actionId)}'`).catch(() => null);
      if (rows && rows.length > 0) act = rows[0].staff_actions;
    }
    if (!act) act = memStaffActions.get(actionId);
    if (!act) return res.status(404).json({ error: 'Action not found' });

    if (act.undone === true || String(act.undone) === 'true') {
      return res.status(409).json({ error: 'Action has already been undone' });
    }

    if (now > Number(act.expires_at)) {
      return res.status(410).json({ error: 'Undo window has expired' });
    }

    const payload = typeof act.payload === 'string' ? JSON.parse(act.payload || '{}') : (act.payload || {});
    if (payload.orderId && payload.previousStatus) {
      if (zcql) {
        await zcql.executeZCQLQuery(
          `UPDATE orders SET status = '${esc(payload.previousStatus)}', updated_at = ${now} WHERE id = '${esc(payload.orderId)}'`
        ).catch(() => {});
      }
      const memO = memOrders.get(payload.orderId);
      if (memO) {
        memO.status = payload.previousStatus;
        memO.updated_at = now;
      }
    }

    act.undone = true;
    if (zcql) {
      await zcql.executeZCQLQuery(`UPDATE staff_actions SET undone = true WHERE id = '${esc(actionId)}'`).catch(() => {});
    }

    res.json({ ok: true, undone: true });
  } catch (err) {
    res.status(500).json({ error: 'Undo failed: ' + err.message });
  }
});


// G2. Trigger Printer Test Print
router.post('/printers/:id/test-print', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const printerId = req.params.id;
    const now = nowSec();

    let printerName = (req.body && req.body.printerName) || printerId;
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery(`SELECT name FROM printers WHERE id = '${esc(printerId)}' OR name = '${esc(printerId)}' LIMIT 1`);
        if (rows && rows.length > 0) printerName = rows[0].printers.name;
      } catch (_) {}
    }

    const printJobId = crypto.randomUUID();
    if (zcql) {
      await zcql.executeZCQLQuery(
        `INSERT INTO print_jobs (id, item_id, attempt, status, pages_done, pages_total, printer, created_at, updated_at) VALUES ('${printJobId}', 'test-print-${esc(printerId)}', 1, 'queued', 0, 1, '${esc(printerName)}', ${now}, ${now})`
      ).catch(() => {});
    }
    memPrintJobs.set(printJobId, {
      id: printJobId,
      item_id: `test-print-${printerId}`,
      attempt: 1,
      status: 'queued',
      pages_done: 0,
      pages_total: 1,
      printer: printerName,
      created_at: now,
      updated_at: now
    });

    res.json({ ok: true, jobId: printJobId, printer: printerName, message: 'Test print queued' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to queue test print: ' + err.message });
  }
});

// G3. Trigger Print QR Code
router.post('/printers/:id/print-qr', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const printerId = req.params.id;
    const now = nowSec();

    let printerName = (req.body && req.body.printerName) || printerId;
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery(`SELECT name FROM printers WHERE id = '${esc(printerId)}' OR name = '${esc(printerId)}' LIMIT 1`);
        if (rows && rows.length > 0) printerName = rows[0].printers.name;
      } catch (_) {}
    }

    const printJobId = crypto.randomUUID();
    if (zcql) {
      await zcql.executeZCQLQuery(
        `INSERT INTO print_jobs (id, item_id, attempt, status, pages_done, pages_total, printer, created_at, updated_at) VALUES ('${printJobId}', 'print-qr-${esc(printerId)}', 1, 'queued', 0, 1, '${esc(printerName)}', ${now}, ${now})`
      ).catch(() => {});
    }
    memPrintJobs.set(printJobId, {
      id: printJobId,
      item_id: `print-qr-${printerId}`,
      attempt: 1,
      status: 'queued',
      pages_done: 0,
      pages_total: 1,
      printer: printerName,
      created_at: now,
      updated_at: now
    });

    res.json({ ok: true, jobId: printJobId, printer: printerName, message: 'Print QR queued' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to queue print QR: ' + err.message });
  }
});

// G4. Manually Add / Configure Printer
router.post('/printers/add', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const { name, role = 'both', online = true, ip, port, protocol, device_id } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Printer name is required' });
    }
    const printerName = name.trim();
    const now = nowSec();
    const printerId = crypto.randomUUID();
    const deviceKey = String(device_id || req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
    const isSubRole = role === 'bw_small' || role === 'colour_small' || role === 'photo_bw' || role === 'passport_photo';

    const dbPrinterRole = (role === 'bw_small' || role === 'photo_bw') ? 'bw' : (role === 'colour_small' ? 'colour' : (role === 'passport_photo' ? 'photo' : role));
    if (zcql) {
      try {
        const existing = await zcql.executeZCQLQuery(`SELECT id FROM printers WHERE name = '${esc(printerName)}' LIMIT 1`);
        if (existing && existing.length > 0) {
          if (!isSubRole) {
            await zcql.executeZCQLQuery(`UPDATE printers SET role = '${esc(dbPrinterRole)}', online = ${!!online}, last_seen = ${now} WHERE id = '${existing[0].printers.id}'`);
          }
        } else {
          await zcql.executeZCQLQuery(`INSERT INTO printers (id, name, role, online, status, last_seen) VALUES ('${printerId}', '${esc(printerName)}', '${esc(dbPrinterRole)}', ${!!online}, 'ready', ${now})`);
        }
      } catch (_) {}
    }

    if (global.__printbk_printers) {
      const prevMem = global.__printbk_printers.get(printerName);
      global.__printbk_printers.set(printerName, {
        ...(prevMem || {}),
        id: printerId,
        name: printerName,
        role: (isSubRole && prevMem?.role) ? prevMem.role : dbPrinterRole,
        online: !!online,
        status: 'ready',
        last_seen: now,
        ip: ip || null,
        port: port || (protocol === 'lpr' ? 515 : 9100),
        protocol: protocol || 'raw'
      });
    }

    // Keep authoritative printer mapping scoped to THIS PC when deviceKey is provided (never clobber other PCs)
    if (['bw', 'bw_small', 'colour', 'colour_small', 'photo', 'photo_bw', 'passport_photo'].includes(role)) {
      const memShop = global.__printbk_shop_settings || (global.__printbk_shop_settings = {});
      let currentInfo = typeof memShop.shop_info === 'string' ? JSON.parse(memShop.shop_info || '{}') : (memShop.shop_info || {});
      if (zcql) {
        try {
          const sRows = await zcql.executeZCQLQuery(`SELECT shop_info, updated_at FROM shop_settings WHERE id = 'default' LIMIT 1`);
          if (sRows && sRows.length > 0) {
            const dbInfo = typeof sRows[0].shop_settings.shop_info === 'string' ? JSON.parse(sRows[0].shop_settings.shop_info || '{}') : (sRows[0].shop_settings.shop_info || {});
            const dbUpd = Number(sRows[0].shop_settings.updated_at || 0);
            const memUpd = Number(memShop.updated_at || 0);
            if (dbUpd >= memUpd) currentInfo = dbInfo;
          }
        } catch (_) {}
      }

      const existingByDev = currentInfo.printer_mappings_by_device || {};
      let nextShopInfo;
      if (deviceKey) {
        const nextDeviceMapping = {
          ...(existingByDev[deviceKey] || currentInfo.printer_mapping || {}),
          [role]: printerName
        };
        const isFirstDevice = !currentInfo.printer_mapping?.bw && Object.keys(existingByDev).filter((k) => k !== deviceKey).length === 0;
        nextShopInfo = {
          ...currentInfo,
          printer_mappings_by_device: {
            ...existingByDev,
            [deviceKey]: nextDeviceMapping
          },
          ...(isFirstDevice ? { printer_mapping: nextDeviceMapping } : {})
        };
      } else {
        const nextMapping = {
          ...(currentInfo.printer_mapping || {}),
          [role]: printerName
        };
        nextShopInfo = { ...currentInfo, printer_mapping: nextMapping };
      }

      Object.assign(memShop, {
        shop_info: nextShopInfo,
        updated_at: now
      });

      if (zcql) {
        try {
          await zcql.executeZCQLQuery(
            `UPDATE shop_settings SET shop_info = '${esc(JSON.stringify(nextShopInfo))}', updated_at = ${now} WHERE id = 'default'`
          );
        } catch (_) {}
      }
    }

    if (global.__printbk_bumpEpoch) {
      global.__printbk_bumpEpoch('printers');
    }
    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp).catch(() => {});
    }

    res.json({ ok: true, printer: { id: printerId, name: printerName, role, online: !!online, status: 'ready', ip, port, protocol } });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add printer: ' + err.message });
  }
});

// G2. Get Full Shop Settings (Staff Authenticated)
router.get('/settings', authenticateStaff, async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    let s = null;
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery("SELECT * FROM shop_settings WHERE id = 'default' LIMIT 1");
        if (rows && rows.length > 0) s = rows[0].shop_settings;
      } catch (_) {}
    }
    const mem = global.__printbk_shop_settings;
    const now = nowSec();

    let printers = [];
    if (zcql) {
      try {
        const pRows = await zcql.executeZCQLQuery("SELECT * FROM printers");
        printers = (pRows || []).map(r => ({
          id: r.printers.id,
          name: r.printers.name,
          role: r.printers.role,
          online: r.printers.online !== false && String(r.printers.online) !== 'false',
          status: r.printers.status
        }));
      } catch (_) {}
    }
    if (printers.length === 0 && global.__printbk_printers) {
      for (const p of global.__printbk_printers.values()) {
        printers.push(p);
      }
    }

    const rates = typeof s?.rates === 'string' ? JSON.parse(s.rates) : (s?.rates || mem?.rates || {});
    const services = typeof s?.services === 'string' ? JSON.parse(s.services) : (s?.services || mem?.services || {});
    const payments = typeof s?.payments === 'string' ? JSON.parse(s.payments) : (s?.payments || mem?.payments || {});
    const shop_info = typeof s?.shop_info === 'string' ? JSON.parse(s.shop_info) : (s?.shop_info || mem?.shop_info || {});

    const settings = {
      version: Number(s?.version || mem?.version || 1),
      open: s ? (s.open !== false && String(s.open) !== 'false') : (mem?.open !== false),
      closed_since: (typeof shop_info === 'object' && shop_info.closed_since !== undefined)
        ? (shop_info.closed_since ? Number(shop_info.closed_since) : null)
        : (s?.closed_since || mem?.closed_since || null),
      override_until: (typeof shop_info === 'object' && shop_info.override_until !== undefined)
        ? (shop_info.override_until ? Number(shop_info.override_until) : null)
        : (s?.override_until || mem?.override_until || null),
      hours_enabled: (typeof shop_info === 'object' && shop_info.hours_enabled !== undefined)
        ? Boolean(shop_info.hours_enabled)
        : (s?.hours_enabled === true || String(s?.hours_enabled) === 'true' || mem?.hours_enabled === true),
      paused: (typeof shop_info === 'object' && shop_info.paused !== undefined)
        ? Boolean(shop_info.paused)
        : (s?.paused === true || String(s?.paused) === 'true' || mem?.paused === true),
      announcement: s?.announcement ?? mem?.announcement ?? '',
      rates,
      services,
      payments,
      shop_info,
      delete_delay_minutes: Number(s?.delete_delay_minutes || mem?.delete_delay_minutes || 5),
      mixed_colour_mode: s?.mixed_colour_mode || mem?.mixed_colour_mode || 'split',
      printer_mapping: (() => {
        const devKey = String(req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
        const byDev = shop_info.printer_mappings_by_device || {};
        return (devKey && byDev[devKey]) ? byDev[devKey] : (shop_info.printer_mapping || {});
      })(),
      printers,
      updated_at: Number(s?.updated_at || mem?.updated_at || now),
      upilerify_configured: true,
      upilerify_mode: (process.env.UPILERIFY_BASE_URL || payments.upilerifyBaseUrl) ? 'external' : 'embedded',
      upilerify_base_url: process.env.UPILERIFY_BASE_URL || payments.upilerifyBaseUrl || '',
      merchant_upi_id: process.env.MERCHANT_UPI_ID || process.env.DEFAULT_UPI_ID || process.env.UPI_ID || payments.upiVpa || rates.upiVpa || 'Q098686787@ybl'
    };

    res.json({ ok: true, settings });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch settings: ' + err.message });
  }
});

// H. Update Shop Settings (Validated, Versioned & Audited - accepts PUT, PATCH, POST)
router.all(['/settings', '/settings/update', '/shop-settings'], authenticateStaff, async (req, res, next) => {
  if (req.method === 'GET') return next();
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    let existing = {};
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery("SELECT * FROM shop_settings WHERE id = 'default' LIMIT 1");
        if (rows && rows.length > 0) {
          existing = rows[0].shop_settings || {};
        }
      } catch (_) {}
    }
    const mem = global.__printbk_shop_settings || (global.__printbk_shop_settings = {});

    // Optimistic Version Advancement
    const currentVersion = Number(existing.version || mem.version || 1);
    const expected = typeof req.body.expected_version !== 'undefined' && req.body.expected_version !== null
      ? Number(req.body.expected_version)
      : currentVersion;
    const newVersion = Math.max(currentVersion, expected) + 1;

    // Input Validation
    const incomingRates = (req.body.rates && typeof req.body.rates === 'object') ? req.body.rates : (req.body.pricing && typeof req.body.pricing === 'object' ? req.body.pricing : null);
    if (incomingRates) {
      for (const [key, val] of Object.entries(incomingRates)) {
        if (typeof val === 'number' && (isNaN(val) || val < 0)) {
          return res.status(400).json({ error: `Rate for "${key}" cannot be negative` });
        }
        if (typeof val === 'object' && val !== null) {
          for (const [subKey, subVal] of Object.entries(val)) {
            if (typeof subVal === 'number' && (isNaN(subVal) || subVal < 0)) {
              return res.status(400).json({ error: `Rate for "${key}.${subKey}" cannot be negative` });
            }
          }
        }
      }
    }
    if (typeof req.body.delete_delay_minutes !== 'undefined') {
      const d = Number(req.body.delete_delay_minutes);
      if (isNaN(d) || d < 1 || d > 60) {
        return res.status(400).json({ error: 'Delete delay must be between 1 and 60 minutes' });
      }
    }


    // Track open status, closed_since, and override_until
    let isOpen = existing.open !== false && String(existing.open) !== 'false';
    let closedSince = existing.closed_since || mem.closed_since || null;
    let overrideUntil = existing.override_until || mem.override_until || null;

    if (typeof req.body.open !== 'undefined') {
      const requestedOpen = req.body.open === true || req.body.open === 'true';
      if (isOpen && !requestedOpen) {
        // Closing always wins: immediate close, reset override
        closedSince = now;
        overrideUntil = null;
      } else if (!isOpen && requestedOpen) {
        closedSince = null;
        // Check if opening outside scheduled hours -> activate "Open Now" override
        const hoursConfig = req.body.hours || (req.body.shop_info && req.body.shop_info.hours) || existing.hours || (existing.shop_info && existing.shop_info.hours) || '8:30 AM – 6:00 PM (Mon–Sat)';
        const closingInfo = getNextClosingTime(hoursConfig, new Date(now * 1000));
        overrideUntil = closingInfo ? closingInfo.nextCloseSec : null;
      }
      isOpen = requestedOpen;
    }

    let isPaused = typeof req.body.paused !== 'undefined'
      ? (req.body.paused === true || req.body.paused === 'true')
      : (existing.paused === true || String(existing.paused) === 'true' || mem.paused === true);
    let hoursEnabled = typeof req.body.hours_enabled !== 'undefined'
      ? (req.body.hours_enabled === true || req.body.hours_enabled === 'true')
      : (typeof req.body.open_by_hours !== 'undefined'
          ? (req.body.open_by_hours === true || req.body.open_by_hours === 'true')
          : (existing.hours_enabled === true || String(existing.hours_enabled) === 'true' || mem.hours_enabled === true));

    // Merge shop_info
    let existingShopInfo = {};
    try {
      existingShopInfo = typeof existing.shop_info === 'string' ? JSON.parse(existing.shop_info) : (existing.shop_info || mem.shop_info || {});
    } catch (_) {}

    const shopInfoMerged = {
      ...existingShopInfo,
      ...(req.body.shop_info || {}),
      closed_since: closedSince,
      override_until: overrideUntil,
      hours_enabled: hoursEnabled,
      paused: isPaused
    };
    const settingsDeviceKey = String(req.body.device_id || req.headers?.['x-staff-device-id'] || req.staffDevice?.id || '').trim();
    if (req.body.device_printer_mapping && settingsDeviceKey) {
      const existingByDev = existingShopInfo.printer_mappings_by_device || {};
      const nextDevMap = {
        ...(existingByDev[settingsDeviceKey] || existingShopInfo.printer_mapping || {}),
        ...req.body.device_printer_mapping
      };
      shopInfoMerged.printer_mappings_by_device = {
        ...existingByDev,
        [settingsDeviceKey]: nextDevMap
      };
      const otherDevicesCount = Object.keys(existingByDev).filter((k) => k !== settingsDeviceKey).length;
      if (!existingShopInfo.printer_mapping?.bw && otherDevicesCount === 0) {
        shopInfoMerged.printer_mapping = nextDevMap;
      }
    }
    if (req.body.printer_mapping) {
      if (settingsDeviceKey && req.body.scope !== 'global') {
        const existingByDev = existingShopInfo.printer_mappings_by_device || {};
        shopInfoMerged.printer_mappings_by_device = {
          ...existingByDev,
          [settingsDeviceKey]: {
            ...(existingByDev[settingsDeviceKey] || {}),
            ...req.body.printer_mapping
          }
        };
        const otherDevicesCount = Object.keys(existingByDev).filter((k) => k !== settingsDeviceKey).length;
        if (!existingShopInfo.printer_mapping?.bw && otherDevicesCount === 0) {
          shopInfoMerged.printer_mapping = {
            ...(existingShopInfo.printer_mapping || {}),
            ...req.body.printer_mapping
          };
        }
      } else {
        shopInfoMerged.printer_mapping = {
          ...(existingShopInfo.printer_mapping || {}),
          ...req.body.printer_mapping
        };
      }
    }

    // Merge rates
    let existingRates = {};
    try {
      existingRates = typeof existing.rates === 'string' ? JSON.parse(existing.rates) : (existing.rates || mem.rates || {});
    } catch (_) {}
    const ratesMerged = {
      ...existingRates,
      ...(incomingRates || {})
    };

    // Merge services
    let existingServices = {};
    try {
      existingServices = typeof existing.services === 'string' ? JSON.parse(existing.services) : (existing.services || mem.services || {});
    } catch (_) {}
    const servicesMerged = {
      ...existingServices,
      ...(req.body.services || {})
    };

    // Merge payments
    let existingPayments = {};
    try {
      existingPayments = typeof existing.payments === 'string' ? JSON.parse(existing.payments) : (existing.payments || mem.payments || {});
    } catch (_) {}
    const paymentsMerged = {
      ...existingPayments,
      ...(req.body.payments || {})
    };

    const announcement = typeof req.body.announcement !== 'undefined' ? req.body.announcement : (existing.announcement ?? mem.announcement ?? '');
    const deleteDelay = typeof req.body.delete_delay_minutes !== 'undefined' ? Number(req.body.delete_delay_minutes) : (Number(existing.delete_delay_minutes) || 5);
    const mixedMode = req.body.mixed_colour_mode || existing.mixed_colour_mode || mem.mixed_colour_mode || 'split';

    // Update in-memory store immediately
    mem.version = newVersion;
    mem.open = isOpen;
    mem.paused = isPaused;
    mem.hours_enabled = hoursEnabled;
    mem.open_by_hours = hoursEnabled;
    mem.closed_since = closedSince;
    mem.override_until = overrideUntil;
    mem.announcement = announcement;
    mem.rates = ratesMerged;
    mem.services = servicesMerged;
    mem.payments = paymentsMerged;
    mem.shop_info = shopInfoMerged;
    mem.delete_delay_minutes = deleteDelay;
    mem.mixed_colour_mode = mixedMode;
    mem.updated_at = now;

    // Persist to ZCQL
    if (zcql) {
      const updates = [
        `version = ${newVersion}`,
        `open = ${isOpen}`,
        `announcement = '${esc(announcement)}'`,
        `rates = '${esc(JSON.stringify(ratesMerged))}'`,
        `services = '${esc(JSON.stringify(servicesMerged))}'`,
        `payments = '${esc(JSON.stringify(paymentsMerged))}'`,
        `shop_info = '${esc(JSON.stringify(shopInfoMerged))}'`,
        `delete_delay_minutes = ${deleteDelay}`,
        `mixed_colour_mode = '${esc(mixedMode)}'`,
        `updated_at = ${now}`
      ];

      try {
        await zcql.executeZCQLQuery(`UPDATE shop_settings SET ${updates.join(', ')} WHERE id = 'default'`);
      } catch (updateErr) {
        console.error('[staff/settings] UPDATE failed:', updateErr?.message);
        try {
          const ratesJson = esc(JSON.stringify(ratesMerged));
          const servicesJson = esc(JSON.stringify(servicesMerged));
          const paymentsJson = esc(JSON.stringify(paymentsMerged));
          const shopJson = esc(JSON.stringify(shopInfoMerged));
          await zcql.executeZCQLQuery(
            `INSERT INTO shop_settings (id, version, rates, services, payments, shop_info, delete_delay_minutes, mixed_colour_mode, open, announcement, updated_at) VALUES ('default', ${newVersion}, '${ratesJson}', '${servicesJson}', '${paymentsJson}', '${shopJson}', ${deleteDelay}, '${esc(mixedMode)}', ${isOpen}, '${esc(announcement)}', ${now})`
          ).catch(() => {});
        } catch (_) {}
      }
    }

    // Audit event
    recordAudit(zcql, {
      orderId: 'shop_settings',
      actorType: 'staff',
      actorLabel: req.staffDevice?.label || 'Counter PC',
      action: 'update_settings',
      fromStatus: String(currentVersion),
      toStatus: String(newVersion)
    }).catch(() => {});

    const effective = computeEffectiveShopStatus(mem, now);

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp, 'all');
    }
    if (global.__printbk_epochs) {
      global.__printbk_epochs._loadedConfigAt = now;
    }

    res.json({
      ok: true,
      version: newVersion,
      open: effective.open,
      effectiveOpen: effective.open,
      closedSince: effective.closedSince,
      reopenAt: effective.reopenAt,
      announcement: effective.announcement,
      settings: {
        version: newVersion,
        open: effective.open,
        closed_since: effective.closedSince,
        announcement,
        rates: ratesMerged,
        services: servicesMerged,
        payments: paymentsMerged,
        shop_info: shopInfoMerged,
        delete_delay_minutes: deleteDelay,
        mixed_colour_mode: mixedMode,
        updated_at: now
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update settings: ' + err.message });
  }
});

// I. Historical Orders
router.get('/history', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const search = req.query.search ? esc(req.query.search.trim()) : '';

    let query = `SELECT id, order_number, status, total, basket, created_at, updated_at, is_test FROM orders WHERE (is_test IS NULL OR is_test = false) AND status IN ('completed', 'cancelled', 'rejected', 'expired')`;
    if (search) {
      query += ` AND order_number = ${Number(search) || 0}`;
    }
    query += ` ORDER BY created_at DESC LIMIT 50`;

    const rows = zcql ? (await zcql.executeZCQLQuery(query).catch(async () => {
      // Fallback if is_test column is not yet added in table schema
      const fallbackQuery = `SELECT id, order_number, status, total, basket, created_at, updated_at FROM orders WHERE status IN ('completed', 'cancelled', 'rejected', 'expired') ${search ? `AND order_number = ${Number(search) || 0}` : ''} ORDER BY created_at DESC LIMIT 50`;
      return zcql.executeZCQLQuery(fallbackQuery).catch(() => []);
    })) : [];

    const list = (rows || []).map(r => {
      const o = r.orders;
      let b = {};
      try { b = JSON.parse(o.basket || '{}'); } catch (_) {}
      if (o.is_test === true || String(o.is_test) === 'true' || b.is_test === true) {
        return null;
      }

      const created = Number(o.created_at || 0);
      const updated = Number(o.updated_at || 0);
      const durationSec = (updated > created) ? (updated - created) : 0;
      const speedStr = durationSec > 0 ? `${Math.floor(durationSec / 60)}m ${String(durationSec % 60).padStart(2, '0')}s` : '—';

      return {
        order: Number(o.order_number || 0),
        time: created > 0 ? new Date(created * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—',
        code: b.pickupCode || (o.order_number ? String(o.order_number).slice(-4) : '—'),
        files: (b.files || []).map(f => f.name).join(' · ') || 'Document',
        pages: (b.files || []).reduce((acc, f) => acc + resolveSelectedPagesCount(f), 0),
        payment: computePaymentStatus(o),
        payment_status: computePaymentStatus(o),
        amount: Number(o.total || 0),
        status: o.status ? (o.status.charAt(0).toUpperCase() + o.status.slice(1)) : 'Unknown',
        speed: speedStr
      };
    }).filter(Boolean);

    res.json({ ok: true, orders: list });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch history: ' + err.message });
  }
});

// J. Today KPI Analytics
router.get('/today', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const startOfDay = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);

    let collected = 0;
    let cash = 0;
    let upi = 0;
    let orderCount = 0;
    let totalPages = 0;
    const waitTimes = [];

    const rows = zcql ? (await zcql.executeZCQLQuery(`SELECT status, total, basket, created_at, updated_at, is_test FROM orders WHERE created_at >= ${startOfDay}`).catch(async () => {
      return zcql.executeZCQLQuery(`SELECT status, total, basket, created_at, updated_at FROM orders WHERE created_at >= ${startOfDay}`).catch(() => []);
    })) : [];

    for (const r of (rows || [])) {
      const o = r.orders;
      let b = {};
      try { b = JSON.parse(o.basket || '{}'); } catch (_) {}
      if (o.is_test === true || String(o.is_test) === 'true' || b.is_test === true) {
        continue;
      }

      if (['cash_collected', 'upi_claimed', 'processing', 'printing', 'ready', 'completed'].includes(o.status)) {
        orderCount++;
        const tot = Number(o.total || 0);
        collected += tot;
        if (o.status === 'cash_collected') cash += tot;
        else upi += tot;

        for (const f of (b.files || [])) {
          totalPages += resolveSelectedPagesCount(f) * Number(f.settings?.copies || 1);
        }

        const created = Number(o.created_at || 0);
        const updated = Number(o.updated_at || 0);
        if (['completed', 'ready'].includes(o.status) && updated > created) {
          waitTimes.push(updated - created);
        }
      }
    }

    const avgSec = waitTimes.length > 0 ? Math.round(waitTimes.reduce((a, b) => a + b, 0) / waitTimes.length) : 0;
    const averageWait = avgSec > 0 ? `${Math.floor(avgSec / 60)}m ${String(avgSec % 60).padStart(2, '0')}s` : '—';

    res.json({
      ok: true,
      collected,
      orders: orderCount,
      pages: totalPages,
      cash,
      online: upi,
      averageWait
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to aggregate today KPI: ' + err.message });
  }
});

// K. Staff & Agent Device Management
router.get('/devices', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    let list = [];
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery(`SELECT ROWID, label, created_at, last_seen_at, revoked FROM staff_devices ORDER BY created_at DESC`).catch(() => []);
        list = (rows || []).map(r => ({ id: r.staff_devices.ROWID || r.staff_devices.id, ...r.staff_devices }));
      } catch (_) {}
    }
    if (list.length === 0) {
      list = Array.from(memStaffDevices.values()).map(d => ({
        id: d.id,
        label: d.label,
        created_at: d.created_at,
        last_seen_at: d.last_seen_at,
        revoked: !!d.revoked
      }));
    }
    res.json({ ok: true, devices: list });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list staff devices: ' + err.message });
  }
});

router.post('/devices/:id/revoke', async (req, res) => {
  try {
    const targetId = req.params.id;
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    if (zcql) {
      await zcql.executeZCQLQuery(`UPDATE staff_devices SET revoked = true WHERE ROWID = ${targetId} OR label LIKE '%${esc(targetId)}%'`).catch(() => {});
    }
    for (const d of memStaffDevices.values()) {
      if (d.id === targetId) {
        d.revoked = true;
        d.last_seen_at = now;
      }
    }
    res.json({ ok: true, deviceId: targetId, revoked: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke staff device: ' + err.message });
  }
});

router.get('/agent-devices', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    let list = [];
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery(`SELECT ROWID, label, created_at, last_seen_at, revoked FROM agent_devices ORDER BY created_at DESC`).catch(() => []);
        list = (rows || []).map(r => ({ id: r.agent_devices.ROWID || r.agent_devices.id, ...r.agent_devices }));
      } catch (_) {}
    }
    if (list.length === 0) {
      list = Array.from(memAgentDevices.values()).map(d => ({
        id: d.id,
        label: d.label,
        created_at: d.created_at,
        last_seen_at: d.last_seen_at,
        revoked: !!d.revoked
      }));
    }
    res.json({ ok: true, devices: list });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list agent devices: ' + err.message });
  }
});

router.post('/agent-devices/:id/revoke', async (req, res) => {
  try {
    const targetId = req.params.id;
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    if (zcql) {
      await zcql.executeZCQLQuery(`UPDATE agent_devices SET revoked = true WHERE ROWID = ${targetId} OR label LIKE '%${esc(targetId)}%'`).catch(() => {});
    }
    for (const d of memAgentDevices.values()) {
      if (d.id === targetId) {
        d.revoked = true;
        d.last_seen_at = now;
      }
    }
    res.json({ ok: true, deviceId: targetId, revoked: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke agent device: ' + err.message });
  }
});

/* ─── K2. Paired Counters (Unified PC Management) ─────────────────── */
const memPairedCounters = global.__printbk_paired_counters || (global.__printbk_paired_counters = new Map());

router.get('/counters', async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const map = new Map();

    // 1. Load from memory registry
    for (const c of memPairedCounters.values()) {
      map.set(c.id, { ...c });
    }

    // 2. Load ALL staff_devices from Datastore
    if (zcql) {
      try {
        const rows = await zcql.executeZCQLQuery(
          `SELECT ROWID, label, created_at, last_seen_at, revoked FROM staff_devices ORDER BY created_at DESC`
        ).catch(() => []);
        for (const row of rows || []) {
          const d = row.staff_devices;
          if (!d) continue;
          const match = d.label ? d.label.match(/^(.*?) \(Counter UI\) \[COUNTER:([^:]+)(?::([^:]+):([^\]]+))?\]/) : null;
          if (match) {
            const rawLabel = match[1];
            const counterId = match[2];
            const appVersion = match[3] || '1.0.0';
            const agentVersion = match[4] || '1.0.0';
            if (!map.has(counterId)) {
              map.set(counterId, {
                id: counterId,
                label: rawLabel,
                staff_device_id: d.ROWID || d.id,
                app_version: appVersion,
                agent_version: agentVersion,
                created_at: d.created_at,
                last_seen_at: d.last_seen_at,
                revoked: d.revoked === true || String(d.revoked) === 'true'
              });
            } else {
              const existing = map.get(counterId);
              existing.revoked = existing.revoked || (d.revoked === true || String(d.revoked) === 'true');
              existing.last_seen_at = Math.max(existing.last_seen_at || 0, d.last_seen_at || 0);
            }
          } else {
            // General paired staff workstation / PC
            const devId = String(d.ROWID || d.id);
            if (!map.has(devId)) {
              map.set(devId, {
                id: devId,
                label: d.label || 'Counter Workstation',
                staff_device_id: devId,
                app_version: '1.0.0',
                agent_version: '1.0.0',
                created_at: d.created_at,
                last_seen_at: d.last_seen_at,
                revoked: d.revoked === true || String(d.revoked) === 'true'
              });
            }
          }
        }
      } catch (_) {}

      // 2b. Load agent_devices from Datastore
      try {
        const aRows = await zcql.executeZCQLQuery(
          `SELECT ROWID, label, created_at, last_seen_at, revoked FROM agent_devices ORDER BY created_at DESC`
        ).catch(() => []);
        for (const row of aRows || []) {
          const d = row.agent_devices;
          if (!d) continue;
          const devId = 'agent_' + String(d.ROWID || d.id);
          const alreadyLinked = Array.from(map.values()).some(c => c.label === d.label || (d.label && c.id && d.label.includes(c.id)));
          if (!alreadyLinked && !map.has(devId)) {
            map.set(devId, {
              id: devId,
              label: d.label || 'Print Agent PC',
              staff_device_id: d.ROWID || d.id,
              app_version: '1.0.0',
              agent_version: '1.0.0',
              created_at: d.created_at,
              last_seen_at: d.last_seen_at,
              revoked: d.revoked === true || String(d.revoked) === 'true'
            });
          }
        }
      } catch (_) {}
    }

    const counters = Array.from(map.values()).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    res.json({ ok: true, counters });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list paired counters: ' + err.message });
  }
});

router.post('/counters/:id/revoke', async (req, res) => {
  try {
    const counterId = req.params.id;
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();

    // 1. Mark in memory registry
    let found = false;
    if (memPairedCounters.has(counterId)) {
      const c = memPairedCounters.get(counterId);
      c.revoked = true;
      c.last_seen_at = now;
      found = true;
    }

    // Revoke staff device(s) linked to this counter in memory
    for (const d of memStaffDevices.values()) {
      if (d.counter_id === counterId || (d.label && d.label.includes(`[COUNTER:${counterId}`))) {
        d.revoked = true;
        d.last_seen_at = now;
        found = true;
      }
    }

    // Revoke agent device(s) linked to this counter in memory
    for (const d of memAgentDevices.values()) {
      if (d.counter_id === counterId || (d.label && d.label.includes(`[COUNTER:${counterId}`))) {
        d.revoked = true;
        d.last_seen_at = now;
        found = true;
      }
    }

    // 2. Revoke in Datastore
    if (zcql) {
      await zcql.executeZCQLQuery(
        `UPDATE staff_devices SET revoked = true WHERE label LIKE '%[COUNTER:${esc(counterId)}%'`
      ).catch(() => {});

      await zcql.executeZCQLQuery(
        `UPDATE agent_devices SET revoked = true WHERE label LIKE '%[COUNTER:${esc(counterId)}%'`
      ).catch(() => {});
    }

    res.json({
      ok: true,
      counterId,
      revoked: true,
      message: 'Counter PC revoked: both staff UI and print agent credentials invalidated'
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke counter: ' + err.message });
  }
});

router.post('/counters/reset-all', authenticateStaff, async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;

    let deletedStaffDevices = 0;
    let deletedAgentDevices = 0;
    let deletedPrinters = 0;

    if (zcql) {
      const datastore = catalystApp ? catalystApp.datastore() : null;

      try {
        const sRows = await zcql.executeZCQLQuery('SELECT ROWID FROM staff_devices').catch(() => []);
        const sIds = (sRows || []).map(r => r.staff_devices?.ROWID).filter(Boolean);
        if (sIds.length > 0) {
          if (datastore) {
            await datastore.table('staff_devices').deleteRows(sIds).catch(async () => {
              await zcql.executeZCQLQuery(`DELETE FROM staff_devices WHERE ROWID IN (${sIds.join(',')})`).catch(() => {});
            });
          } else {
            await zcql.executeZCQLQuery(`DELETE FROM staff_devices WHERE ROWID IN (${sIds.join(',')})`).catch(() => {});
          }
          deletedStaffDevices = sIds.length;
        }
      } catch (_) {}

      try {
        const aRows = await zcql.executeZCQLQuery('SELECT ROWID FROM agent_devices').catch(() => []);
        const aIds = (aRows || []).map(r => r.agent_devices?.ROWID).filter(Boolean);
        if (aIds.length > 0) {
          if (datastore) {
            await datastore.table('agent_devices').deleteRows(aIds).catch(async () => {
              await zcql.executeZCQLQuery(`DELETE FROM agent_devices WHERE ROWID IN (${aIds.join(',')})`).catch(() => {});
            });
          } else {
            await zcql.executeZCQLQuery(`DELETE FROM agent_devices WHERE ROWID IN (${aIds.join(',')})`).catch(() => {});
          }
          deletedAgentDevices = aIds.length;
        }
      } catch (_) {}

      try {
        const pRows = await zcql.executeZCQLQuery('SELECT ROWID FROM printers').catch(() => []);
        const pIds = (pRows || []).map(r => r.printers?.ROWID).filter(Boolean);
        if (pIds.length > 0) {
          if (datastore) {
            await datastore.table('printers').deleteRows(pIds).catch(async () => {
              await zcql.executeZCQLQuery(`DELETE FROM printers WHERE ROWID IN (${pIds.join(',')})`).catch(() => {});
            });
          } else {
            await zcql.executeZCQLQuery(`DELETE FROM printers WHERE ROWID IN (${pIds.join(',')})`).catch(() => {});
          }
          deletedPrinters = pIds.length;
        }
      } catch (_) {}
    }

    // Clear all in-memory registries completely
    memStaffDevices.clear();
    memAgentDevices.clear();
    memPairedCounters.clear();
    if (global.__printbk_printers) global.__printbk_printers.clear();
    if (global.__printbk_counter_rate_limits) global.__printbk_counter_rate_limits.clear();
    if (global.__printbk_used_counter_codes) global.__printbk_used_counter_codes.clear();

    res.json({
      ok: true,
      message: 'All client systems, paired counters, devices, and printers have been completely wiped.',
      deletedStaffDevices,
      deletedAgentDevices,
      deletedPrinters
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reset systems: ' + err.message });
  }
});

/* ─── K3. GET /diagnostics — System & Environment Health (Booleans Only) ─── */
router.get('/diagnostics', authenticateStaff, staffRateLimiter, (req, res) => {
  const diagnostics = {
    ok: true,
    env: {
      staffTokenConfigured: Boolean(process.env.STAFF_TOKEN),
      counterSetupCodeConfigured: Boolean(process.env.COUNTER_SETUP_CODE),
      agentTokenConfigured: Boolean(process.env.AGENT_TOKEN),
      cronSecretConfigured: Boolean(process.env.CRON_SECRET),
      upiConfigured: Boolean(process.env.UPI_ID && process.env.UPI_PAYEE_NAME),
      upilerifyConfigured: true,
      upilerifyExternalConfigured: Boolean(process.env.UPILERIFY_BASE_URL && process.env.UPILERIFY_API_KEY),
      allowedOriginsConfigured: Boolean(process.env.ALLOWED_ORIGINS)
    },
    system: {
      memOrdersLoaded: Boolean(global.__printbk_orders),
      memPrintersLoaded: Boolean(global.__printbk_printers),
      memStaffDevicesLoaded: Boolean(global.__printbk_staff_devices),
      countersPaired: Boolean(global.__printbk_paired_counters && global.__printbk_paired_counters.size > 0)
    },
    serverTime: nowSec()
  };
  res.json(diagnostics);
});

// L. Purge Stale Test Orders (Clear old queue items > 12 hours, or ALL if requested)
router.post(['/orders/purge-stale', '/orders/purge-all', '/orders/purge', '/queue/purge'], async (req, res) => {
  try {
    const catalystApp = getCatalystApp(req);
    const zcql = catalystApp ? catalystApp.zcql() : null;
    const now = nowSec();
    const all = req.body?.all === true || req.query?.all === 'true' || req.path.includes('purge-all') || req.path.includes('queue/purge');
    const staleCutoff = all ? (now + 86400) : (now - (12 * 3600));

    let purgedCount = 0;
    if (zcql) {
      const datastore = catalystApp ? catalystApp.datastore() : null;
      try {
        const staleOrders = await zcql.executeZCQLQuery(
          `SELECT ROWID, id, status FROM orders WHERE created_at < ${staleCutoff} LIMIT 1, 200`
        ).catch(() => null);

        if (staleOrders && staleOrders.length > 0) {
          const updateBatch = [];
          for (const row of staleOrders) {
            const o = row.orders;
            const shouldPurge = all || ['pending_cash', 'pending_payment', 'waiting_payment', 'ready_to_print', 'preparing', 'ready', 'processing', 'upi_claimed', 'PENDING', 'UNDER_REVIEW', 'PAID'].includes(o.status);
            if (shouldPurge) {
              if (o.ROWID) {
                updateBatch.push({ ROWID: o.ROWID, status: 'cancelled', updated_at: now });
              }
              purgedCount++;
            }
          }
          if (updateBatch.length > 0) {
            if (datastore) {
              await datastore.table('orders').updateRows(updateBatch).catch(async () => {
                const ids = updateBatch.map(u => u.ROWID);
                await zcql.executeZCQLQuery(`UPDATE orders SET status = 'cancelled', updated_at = ${now} WHERE ROWID IN (${ids.join(',')})`).catch(() => {});
              });
            } else {
              const ids = updateBatch.map(u => u.ROWID);
              await zcql.executeZCQLQuery(`UPDATE orders SET status = 'cancelled', updated_at = ${now} WHERE ROWID IN (${ids.join(',')})`).catch(() => {});
            }
          }
        }

        const staleItems = await zcql.executeZCQLQuery(
          `SELECT ROWID, id, status FROM order_items WHERE created_at < ${staleCutoff} LIMIT 1, 200`
        ).catch(() => null);

        if (staleItems && staleItems.length > 0) {
          const itemBatch = [];
          for (const row of staleItems) {
            const it = row.order_items;
            if (['waiting_payment', 'preparing', 'ready_to_print', 'waiting_quote', 'quote_sent'].includes(it.status)) {
              if (it.ROWID) {
                itemBatch.push({ ROWID: it.ROWID, status: 'cancelled' });
              }
            }
          }
          if (itemBatch.length > 0) {
            if (datastore) {
              await datastore.table('order_items').updateRows(itemBatch).catch(async () => {
                const ids = itemBatch.map(u => u.ROWID);
                await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'cancelled' WHERE ROWID IN (${ids.join(',')})`).catch(() => {});
              });
            } else {
              const ids = itemBatch.map(u => u.ROWID);
              await zcql.executeZCQLQuery(`UPDATE order_items SET status = 'cancelled' WHERE ROWID IN (${ids.join(',')})`).catch(() => {});
            }
          }
        }
      } catch (zcqlErr) {
        console.error('Purge ZCQL error:', zcqlErr);
      }
    }

    if (all) {
      memOrders.clear();
      memOrderItems.clear();
      memPrintJobs.clear();
      if (global.__printbk_utr_registry) global.__printbk_utr_registry.clear();
    } else {
      for (const [oid, o] of memOrders) {
        if (Number(o.created_at) < staleCutoff && ['pending_cash', 'pending_payment', 'waiting_payment', 'ready_to_print', 'preparing', 'ready', 'processing', 'upi_claimed', 'PENDING', 'UNDER_REVIEW', 'PAID'].includes(o.status)) {
          o.status = 'cancelled';
          o.updated_at = now;
          purgedCount++;
        }
      }

      for (const [iid, it] of memOrderItems) {
        if (Number(it.created_at) < staleCutoff && ['waiting_payment', 'preparing', 'ready_to_print', 'waiting_quote', 'quote_sent'].includes(it.status)) {
          it.status = 'cancelled';
        }
      }
    }

    if (global.__printbk_invalidateCachedQueue) {
      await global.__printbk_invalidateCachedQueue(catalystApp).catch(() => {});
    }

    res.json({ ok: true, purgedCount, message: all ? 'All queue orders wiped cleanly' : 'Stale test orders purged successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to purge stale orders: ' + err.message });
  }
});


module.exports = router;

