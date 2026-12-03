import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PDFDocument, rgb } from '../agent/node_modules/pdf-lib/dist/pdf-lib.esm.js';

process.env.STAFF_TOKEN = 'verify-staff-token';
process.env.AGENT_TOKEN = 'verify-agent-token';
const require = createRequire(import.meta.url);
const shared = require('../packages/shared/dist/index.js');
const agentLayout = require('../agent/dist/src/layout.js');
const apiApp = require('../functions/api/index.js');
const http = require('node:http');

async function makeLabeledPdf(pageCount, labelPrefix) {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= pageCount; i++) {
    const p = doc.addPage([595.28, 841.89]);
    p.drawText(`${labelPrefix} - Page ${i}`, { x: 50, y: 750, size: 18, color: rgb(0, 0, 0) });
  }
  return await doc.save();
}

async function main() {
  console.log('=== PrintBK Workflow Simplification & Print Routing Verification ===');

  // 1. Gallery Image vs PDF Routing Parity + B&W Folder Merge in @printbk/shared
  const galleryBw = { id: 'f1', cloudId: 'c1', name: 'vacation_photo.jpg', size: 1000, mimeType: 'image/jpeg', pages: 1, settings: { copies: 2, colorMode: 'bw', sided: 'single', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } };
  const pdfBw = { id: 'f2', cloudId: 'c2', name: 'assignment.pdf', size: 2000, mimeType: 'application/pdf', pages: 3, settings: { copies: 1, colorMode: 'bw', sided: 'double', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } };
  const galleryColour = { id: 'f3', cloudId: 'c3', name: 'poster.png', size: 1000, mimeType: 'image/png', pages: 1, settings: { copies: 1, colorMode: 'color', sided: 'single', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } };
  const pdfColour = { id: 'f4', cloudId: 'c4', name: 'slides.pdf', size: 3000, mimeType: 'application/pdf', pages: 4, settings: { copies: 1, colorMode: 'color', sided: 'single', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } };
  const photoSheet = { id: 'f5', cloudId: 'c5', name: 'passport_sheet.png', size: 1500, mimeType: 'image/png', pages: 1, isPhotoSheet: true, photoLayout: 'Passport 8-up', photoUnitPrice: 60, settings: { copies: 1, colorMode: 'color', sided: 'single', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } };

  const items = shared.basketToOrderItems({ files: [galleryBw, pdfBw, galleryColour, pdfColour, photoSheet], services: [] });
  const bwBatch = items.find(i => i.type === 'document_bw');
  assert(bwBatch, 'Expected merged B&W batch item');
  assert.equal(bwBatch.specifications.mergedBatch, true, '2+ B&W files must merge into one B&W batch');
  assert.equal(bwBatch.specifications.fileCount, 2, 'B&W batch must combine both gallery B&W and PDF B&W');
  assert.deepEqual(bwBatch.specifications.files.map(f => f.cloudId), ['c1', 'c2'], 'Per-file cloudIds must be preserved in merged B&W batch');

  const colourItems = items.filter(i => i.type === 'document_colour');
  assert.equal(colourItems.length, 2, 'Both gallery PNG in colour mode and colour PDF must produce document_colour items');
  assert(colourItems.every(i => ['color', 'colour'].includes(i.specifications.colorMode)), 'document_colour items must preserve colour mode');

  const photoItems = items.filter(i => i.type === 'photo');
  assert.equal(photoItems.length, 1, 'Only true PhotoTool sheet (isPhotoSheet) should become type: photo');

  console.log('✓ Test 1 passed: Gallery image vs PDF routing parity & B&W folder merge');

  // 2. Agent processDocumentLayout: Colour PDF vs Colour Image vs B&W routing
  const pdfBytes3 = await makeLabeledPdf(3, 'ColourPDF');
  const colourPdfRes = await agentLayout.processDocumentLayout(pdfBytes3, {
    colorMode: undefined,
    colorPlan: { mode: 'color' },
    kind: 'document_colour',
    sides: 'single',
    copies: 1,
  }, 'split');
  assert.equal(colourPdfRes.parts.length, 1);
  assert.equal(colourPdfRes.parts[0].role, 'colour', 'PDF with kind=document_colour / colorPlan.mode=color MUST route to colour role');

  const bwImgRes = await agentLayout.processDocumentLayout(await makeLabeledPdf(1, 'GalleryBW'), {
    colorMode: 'bw',
    kind: 'document_bw',
    sides: 'single',
    copies: 2,
  }, 'split');
  assert.equal(bwImgRes.parts[0].role, 'bw', 'Gallery image with B&W mode MUST route to B&W printer');

  console.log('✓ Test 2 passed: Agent routes colour PDFs and gallery images to exact selected printer role');

  // 3. Copies > 1 expansion with duplex sheet boundary padding (guarantees physical N copies)
  const copy3Duplex = await agentLayout.processDocumentLayout(await makeLabeledPdf(3, 'Duplex3Page'), {
    colorMode: 'bw',
    kind: 'document_bw',
    sides: 'double',
    copies: 3,
  }, 'split');
  const expandedCopies = await agentLayout.expandAndMergePdfParts(copy3Duplex.parts);
  assert.equal(expandedCopies.length, 1);
  assert.equal(expandedCopies[0].copies, 1, 'Copies must be pre-expanded into PDF pages for driver reliability');
  // 3-page duplex doc pads to 4 pages (2 physical sheets) per copy -> 3 * 4 = 12 pages
  assert.equal(expandedCopies[0].pageCount, 12, '3 copies of 3-page duplex doc must expand to 12 sheet-aligned pages');

  console.log('✓ Test 3 passed: Copies > 1 expanded reliably into sheet-aligned PDF pages');

  // 4. B&W Folder Merge: multiple odd/even duplex files MUST NEVER print File 2 onto File 1's page or reverse sheet
  const f1Part = (await agentLayout.processDocumentLayout(await makeLabeledPdf(1, 'FileA'), { colorMode: 'bw', sides: 'double', copies: 1 }, 'split')).parts[0];
  const f2Part = (await agentLayout.processDocumentLayout(await makeLabeledPdf(3, 'FileB'), { colorMode: 'bw', sides: 'double', copies: 1 }, 'split')).parts[0];
  const f3Part = (await agentLayout.processDocumentLayout(await makeLabeledPdf(2, 'FileC'), { colorMode: 'bw', sides: 'double', copies: 1 }, 'split')).parts[0];

  const mergedBw = await agentLayout.expandAndMergePdfParts([f1Part, f2Part, f3Part]);
  assert.equal(mergedBw.length, 1, 'All duplex B&W files in batch must combine into one B&W print stream');
  assert.equal(mergedBw[0].role, 'bw');
  // FileA (1p -> padded 2p), FileB (3p -> padded 4p), FileC (2p) = 8 pages (4 physical duplex sheets)
  assert.equal(mergedBw[0].pageCount, 8, 'Merged B&W duplex stream must preserve blank back-page separation (2+4+2=8 pages)');

  console.log('✓ Test 4 passed: Merged B&W folder preserves exact sheet/page boundaries');

  // 5. Defaults & Simplification Static Integrity Checks on built bundles & sources
  const basketSrc = fs.readFileSync(path.resolve('PrintBK/student/src/store/basket.ts'), 'utf8');
  assert(basketSrc.includes("colorMode: 'bw'") && basketSrc.includes("sided: 'single'"), 'Student defaults must be B&W + One Side (single)');

  const basketUiSrc = fs.readFileSync(path.resolve('PrintBK/student/src/features/basket/Basket.tsx'), 'utf8');
  assert(!basketUiSrc.includes('IMAGE FRAMING'), 'Image framing setting must be removed from Student UI');
  assert(!basketUiSrc.includes('PAPER SIZE'), 'Paper size selector must be removed from Student UI');
  const copiesPos = basketUiSrc.indexOf('COPIES');
  const colourPos = basketUiSrc.indexOf('COLOUR MODE');
  assert(copiesPos > 0 && colourPos > copiesPos, 'COPIES control must appear before COLOUR MODE');

  const staffUiSrc = fs.readFileSync(path.resolve('PrintBK/staff/src/App.tsx'), 'utf8');
  assert(!staffUiSrc.includes('A3 multiplier') && !staffUiSrc.includes('Legal multiplier'), 'A3/Legal multipliers must be removed from Staff pricing UI');
  assert(staffUiSrc.includes('printbkCounter?.updatePrinters'), 'Staff UI printer assignment must push updates to Electron Counter IPC');

  console.log('✓ Test 5 passed: Student & Staff UI defaults and simplifications verified');

  // 6. Backend API Verification: Dynamic Printer Switching + Multi-file B&W order persistence
  await new Promise((resolve, reject) => {
    const server = http.createServer(apiApp);
    server.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port;
        const base = `http://127.0.0.1:${port}`;
        const staffHeaders = { 'Content-Type': 'application/json', 'x-staff-device-token': 'verify-staff-token' };
        const agentHeaders = { 'Content-Type': 'application/json', 'x-agent-device-token': 'verify-agent-token' };

        // 6a. Assign custom Colour & B&W printers via staff API
        let r = await fetch(`${base}/staff/printers/add`, {
          method: 'POST', headers: staffHeaders,
          body: JSON.stringify({ name: 'Canon-PIXMA-Colour-99', role: 'colour', online: true })
        });
        assert.equal(r.status, 200);

        r = await fetch(`${base}/staff/printers/add`, {
          method: 'POST', headers: staffHeaders,
          body: JSON.stringify({ name: 'HP-LaserJet-BW-88', role: 'bw', online: true })
        });
        assert.equal(r.status, 200);

        // 6b. Simulate agent heartbeat reporting printers -> MUST preserve assigned roles & return updated printer_mapping
        r = await fetch(`${base}/agent/heartbeat`, {
          method: 'POST', headers: agentHeaders,
          body: JSON.stringify({
            label: 'TestCounter',
            printers: [
              { name: 'HP-LaserJet-BW-88', role: 'both', online: true },
              { name: 'Canon-PIXMA-Colour-99', role: 'both', online: true }
            ]
          })
        });
        assert.equal(r.status, 200);
        const hb = await r.json();
        assert.equal(hb.shop_settings.printer_mapping.colour, 'Canon-PIXMA-Colour-99', 'Heartbeat must return newly assigned colour printer');
        assert.equal(hb.shop_settings.printer_mapping.bw, 'HP-LaserJet-BW-88', 'Heartbeat must return newly assigned B&W printer');

        // 6c. Place a merged B&W order + Colour image order and approve-print
        r = await fetch(`${base}/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paymentMethod: 'cash',
            files: [
              { id: 'f1', cloudId: 'cloud-bw-1', name: 'img1.jpg', size: 1000, mimeType: 'image/jpeg', pages: 1, settings: { copies: 2, colorMode: 'bw', sided: 'single', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } },
              { id: 'f2', cloudId: 'cloud-bw-2', name: 'notes.pdf', size: 2000, mimeType: 'application/pdf', pages: 3, settings: { copies: 1, colorMode: 'bw', sided: 'double', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } },
              { id: 'f3', cloudId: 'cloud-clr-1', name: 'chart.png', size: 1500, mimeType: 'image/png', pages: 1, settings: { copies: 2, colorMode: 'color', sided: 'single', paper: 'A4', orientation: 'auto', nUp: 1, range: 'all', layout: 'standard' } }
            ],
          })
        });
        assert.equal(r.status, 200, `POST /orders failed with status ${r.status}`);
        const orderBody = await r.json();
        assert.ok(orderBody.orderId);

        // Fetch live board to inspect items
        r = await fetch(`${base}/staff/live`, { headers: staffHeaders });
        const live = await r.json();
        const createdOrder = (live.orders || []).find(o => o.id === orderBody.orderId)
          || live.items?.filter(i => i.order_id === orderBody.orderId);
        const orderItems = (live.items || []).filter(i => i.order_id === orderBody.orderId);
        assert.equal(orderItems.length, 2, 'Order should have 1 merged B&W item + 1 Colour item');
        const bwOrderItem = orderItems.find(i => i.kind === 'document_bw');
        const clrOrderItem = orderItems.find(i => i.kind === 'document_colour');
        const bwRefs = typeof bwOrderItem.file_refs === 'string' ? JSON.parse(bwOrderItem.file_refs) : bwOrderItem.file_refs;
        assert.deepEqual(bwRefs, ['cloud-bw-1', 'cloud-bw-2'], 'Merged B&W order item must persist all file_refs');

        // Approve-print the order and verify BOTH items route to their newly changed printers
        r = await fetch(`${base}/staff/items/${clrOrderItem.id}/approve-print`, {
          method: 'POST', headers: staffHeaders,
          body: JSON.stringify({ orderId: orderBody.orderId })
        });
        assert.equal(r.status, 200);
        const appr = await r.json();
        const jobs = appr.queuedJobs || appr.jobs || [];
        const clrJobMeta = jobs.find(j => j.itemId === clrOrderItem.id);
        const bwJobMeta = jobs.find(j => j.itemId === bwOrderItem.id);
        assert.equal(clrJobMeta?.printer, 'Canon-PIXMA-Colour-99', 'Colour item must route to changed colour printer, not B&W');
        assert.equal(bwJobMeta?.printer, 'HP-LaserJet-BW-88', 'Merged B&W item must route to changed B&W printer');

        // Agent polls /agent/jobs/next -> receives jobs with accurate printers & all merged file_refs
        r = await fetch(`${base}/agent/jobs/next`, { headers: agentHeaders });
        assert.equal(r.status, 200);
        const poll1 = await r.json();
        r = await fetch(`${base}/agent/jobs/next`, { headers: agentHeaders });
        assert.equal(r.status, 200);
        const poll2 = await r.json();
        const polled = [poll1, poll2].filter(p => p && p.job && p.item);
        assert.equal(polled.length, 2, 'Agent must dequeue both B&W merged batch job and Colour job');
        const polledBw = polled.find(p => p.item.kind === 'document_bw');
        const polledClr = polled.find(p => p.item.kind === 'document_colour');
        assert.equal(polledBw.job.printer, 'HP-LaserJet-BW-88');
        assert.equal(polledClr.job.printer, 'Canon-PIXMA-Colour-99');
        assert.deepEqual(polledBw.item.file_refs, ['cloud-bw-1', 'cloud-bw-2'], 'Agent B&W merged job must carry all cloud file_refs');
        assert.deepEqual(polledClr.item.file_refs, ['cloud-clr-1'], 'Agent Colour job must carry gallery PNG cloudId');

        // 7. Verify UPI payment enable/disable end-to-end
        const checkoutSrc = fs.readFileSync(path.resolve('PrintBK/student/src/features/checkout/Checkout.tsx'), 'utf8');
        assert(checkoutSrc.includes('enabledMethods.upi &&'), 'Student Checkout UI must gate UPI card on enabledMethods.upi');

        r = await fetch(`${base}/staff/settings`, {
          method: 'PATCH', headers: staffHeaders,
          body: JSON.stringify({ payments: { cash: true, upi: false } })
        });
        assert.equal(r.status, 200);

        r = await fetch(`${base}/config`);
        assert.equal(r.status, 200);
        const cfgDisabled = await r.json();
        assert.equal(cfgDisabled.paymentMethods.upi, false, '/config must reflect UPI disabled');
        assert.equal(cfgDisabled.upi.enabled, false, '/config upi.enabled must reflect false');

        r = await fetch(`${base}/orders`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            payment: 'UPI',
            files: [{ id: 'u1', cloudId: 'cu1', name: 'doc.pdf', size: 1000, mimeType: 'application/pdf', pages: 1, settings: { copies: 1, colorMode: 'bw', sided: 'single' } }]
          })
        });
        assert.equal(r.status, 400, 'POST /orders with UPI when disabled must return 400');

        r = await fetch(`${base}/staff/settings`, {
          method: 'PATCH', headers: staffHeaders,
          body: JSON.stringify({ payments: { cash: true, upi: true } })
        });
        assert.equal(r.status, 200);

        r = await fetch(`${base}/config`);
        const cfgEnabled = await r.json();
        assert.equal(cfgEnabled.paymentMethods.upi, true, '/config must reflect UPI re-enabled');

        server.close();
        resolve();
      } catch (err) {
        server.close();
        reject(err);
      }
    });
  });

  console.log('✓ Test 6 passed: Backend dynamic printer routing & merged B&W file_refs verified');
  console.log('✓ Test 7 passed: UPI payment enable/disable synchronized end-to-end');
  console.log('\n🎉 All Workflow Simplification, Copies, Merge & Printer Routing checks PASSED!');
}

main().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
