import type { Basket, ShopConfig, PrintFile } from './schemas';
import { parsePageRange } from './parsePageRange';

import { defaultShopConfig } from './defaultConfig';
export { defaultShopConfig };

export interface PriceLine {
  id: string;
  name: string;
  qty: number;
  unitPrice: number;
  total: number;
  detail: string;
  formula?: string;
}

export interface PriceBreakdown {
  lines: PriceLine[];
  subtotal: number;
  rushFee: number;
  gatewayFee: number;
  total: number;
  savingsTip: string | null;
  quotePending: boolean;
}

function roundTo50Paise(val: number): number {
  return Math.round(val * 2) / 2;
}

export const DEFAULT_PHOTO_LAYOUT_RATES: Record<string, number> = {
  'Passport 8-up': 40,
  '4×6': 30,
  '1': 10,
  '2': 15,
  '4': 20,
  'ID card': 20,
  'Aadhaar': 20,
  'Resume': 10,
  'Custom': 25,
};

export function priceOrder(basket: Basket, config: ShopConfig = defaultShopConfig, now: Date = new Date()): PriceBreakdown {
  const lines: PriceLine[] = [];
  let subtotal = 0;
  let quotePending = false;
  
  let potentialSavings = 0;
  let savingsSource = '';

  for (const file of basket.files) {
    if ((file as any).isPhotoSheet) {
      const s = file.settings || ({} as any);
      const copies = s.copies ?? 1;
      const colorMode = s.colorPlan?.mode ?? s.colorMode ?? 'colour';
      const sided = s.sided ?? 'single';
      const layout = (file as any).photoLayout || 'Passport 8-up';
      const isPassportLayout = String(layout).toLowerCase().includes('passport');
      const paper = isPassportLayout ? '4x6' : (s.paper ?? '4x6');

      if ((file as any).perPagePhotoPricing) {
        const bwRate = config.rates.bw ?? 1.50;
        const duplexRate = (config.rates as any).duplex ?? ((config.rates as any).doubleSideDiscount ? Number((bwRate * (1 - (config.rates as any).doubleSideDiscount)).toFixed(2)) : 0.85);
        const colourRate = (config.rates as any).colour ?? config.rates.color ?? 8.00;
        const physicalPages = Math.max(1, file.pages || 1);
        const unitPageRate = colorMode === 'bw'
          ? (sided === 'double' ? duplexRate : bwRate)
          : colourRate;
        const roundedTotal = Math.round(physicalPages * copies * unitPageRate * 100) / 100;
        const formulaStr = `${physicalPages} page${physicalPages > 1 ? 's' : ''} × ${copies} cop${copies > 1 ? 'ies' : 'y'} × ₹${unitPageRate.toFixed(2)}/page`;

        lines.push({
          id: file.id,
          name: file.name,
          qty: copies,
          unitPrice: Math.round((roundedTotal / copies) * 100) / 100,
          total: roundedTotal,
          detail: `${physicalPages} ${paper === '4x6' ? '4×6' : 'A4'} page${physicalPages > 1 ? 's' : ''} · ${colorMode === 'bw' ? 'Black & White' : 'Full Color'} · ${layout}`,
          formula: formulaStr
        });
        subtotal += roundedTotal;
        continue;
      }

      // Base layout rate resolution:
      // 1. file.photoUnitPrice (explicit sheet price)
      // 2. Passport 8-up dedicated rate (config.rates.photoPassport, default ₹40)
      // 3. Unified A4 photo rate (config.rates.photoA4) when explicitly configured
      // 4. Layout-specific legacy fallback (photo4x6, photoRates)
      let baseRate = (typeof (file as any).photoUnitPrice === 'number' && (file as any).photoUnitPrice > 0)
        ? (file as any).photoUnitPrice
        : (layout === 'Passport 8-up' && typeof (config.rates as any).photoPassport === 'number' && (config.rates as any).photoPassport > 0)
          ? (config.rates as any).photoPassport
          : (typeof (config.rates as any).photoA4 === 'number' && (config.rates as any).photoA4 > 0)
            ? (config.rates as any).photoA4
            : (layout === '4×6' && (config.rates as any).photo4x6)
              ? (config.rates as any).photo4x6
              : ((config.rates as any).photoRates?.[layout] ?? DEFAULT_PHOTO_LAYOUT_RATES[layout] ?? 20);

      // Black & white discount: 50% of color rate (minimum ₹5)
      const unitPrice = (colorMode === 'bw')
        ? Math.max(5, Math.round(baseRate * 0.5))
        : baseRate;

      // Paper multiplier (4x6 and A4 standard: 1.0, Glossy/A3/Legal: paperMultipliers or 2.0)
      const paperMult = (paper === '4x6' || paper === 'A4')
        ? 1
        : ((config.rates.paperMultipliers as any)?.[paper] ?? ((paper === 'A3' || paper === 'Glossy' || paper === 'Legal') ? 2 : 1));
      const totalPerSheet = unitPrice * paperMult;
      const roundedTotal = roundTo50Paise(totalPerSheet * copies);

      const paperLabel = paper === 'A3' ? ' · A3 Large' : (paper === '4x6' ? ' · 4×6 Photo' : (paper === 'Glossy' ? ' · Glossy Photo' : ' · Photo Paper'));
      const formulaStr = (paperMult > 1)
        ? `${copies} sheet${copies > 1 ? 's' : ''} × ₹${unitPrice.toFixed(2)} × ${paperMult} (${paper}) (${colorMode === 'bw' ? 'B&W' : 'Colour'})`
        : `${copies} sheet${copies > 1 ? 's' : ''} × ₹${unitPrice.toFixed(2)} (${colorMode === 'bw' ? 'B&W' : 'Colour'})`;

      lines.push({
        id: file.id,
        name: file.name,
        qty: copies,
        unitPrice: Math.round((roundedTotal / copies) * 100) / 100,
        total: roundedTotal,
        detail: `1 photo sheet${paperLabel} · ${colorMode === 'bw' ? 'Black & White' : 'Colour'} · ${layout}`,
        formula: formulaStr
      });
      subtotal += roundedTotal;
      continue;
    }

    const s = file.settings || ({} as any);
    const copies = s.copies ?? 1;
    const nUp = s.nUp ?? 1;
    const colorMode = s.colorPlan?.mode ?? s.colorMode ?? 'bw';
    const sided = s.sided ?? 'single';
    const range = s.range ?? 'all';
    const paper = s.paper ?? 'A4';
    
    const { pages: rawRangePages } = parsePageRange(range, file.pages || 1);
    const separatorSet = new Set<number>(((file as any).separatorPages as number[] | undefined) || []);
    const pages = separatorSet.size > 0
      ? rawRangePages.filter(p => !separatorSet.has(p))
      : rawRangePages;
    let physicalPages = pages.length;

    physicalPages = Math.ceil(physicalPages / nUp);
    
    if (s.booklet) {
       physicalPages = Math.ceil(pages.length / 4) * 2;
    }

    let sheets = physicalPages;
    if (sided === 'double') {
      sheets = Math.ceil(physicalPages / 2);
    }
    const totalSheets = sheets * copies;
    
    let colorPages = 0;
    let bwPages = 0;
    
    if (colorMode === 'color' || colorMode === 'colour') {
      colorPages = physicalPages;
      bwPages = 0;
    } else if (colorMode === 'bw') {
      colorPages = 0;
      bwPages = physicalPages;
    } else if (colorMode === 'custom') {
      const colorSet = new Set(s.colorPlan?.colorPages || []);
      if (s.booklet) {
        for (let i = 0; i < pages.length; i += 2) {
          const slot = pages.slice(i, i + 2);
          if (slot.some(p => colorSet.has(p))) {
            colorPages++;
          } else {
            bwPages++;
          }
        }
      } else {
        for (let i = 0; i < pages.length; i += nUp) {
          const slot = pages.slice(i, i + nUp);
          if (slot.some(p => colorSet.has(p))) {
            colorPages++;
          } else {
            bwPages++;
          }
        }
      }
    } else {
      const ratio = pages.length > 0 ? ((file.colorPages || 0) / (file.pages || 1)) : 0;
      colorPages = Math.ceil(physicalPages * ratio);
      bwPages = physicalPages - colorPages;
    }

    // User-defined exact rates:
    // B&W single: ₹1.50, double: ₹0.85 per page
    // Colour single: ₹8.00, double: ₹8.00 per page
    const paperMult = (config.rates.paperMultipliers as any)?.[paper] ?? 1;
    const bwRate = config.rates.bw ?? 1.50;
    const duplexRate = (config.rates as any).duplex ?? ((config.rates as any).doubleSideDiscount ? Number((bwRate * (1 - (config.rates as any).doubleSideDiscount)).toFixed(2)) : 0.85);
    const colourRate = (config.rates as any).colour ?? config.rates.color ?? 8.00;
    const bulkThreshold = (config.rates as any).bulkTierThreshold ?? (config.rates as any).bulk ?? 100;
    const bulkRate = (config.rates as any).bulkTierRate ?? (config.rates as any).bulkRate ?? 0.80;
    
    let pricePerPageBW = (sided === 'double' ? duplexRate : bwRate) * paperMult;
    let pricePerPageColor = colourRate * paperMult;

    // Bulk tier check for high-volume orders
    if (totalSheets >= bulkThreshold) {
      pricePerPageBW = Math.min(pricePerPageBW, bulkRate * paperMult);
    }
    
    const fileTotal = (bwPages * pricePerPageBW + colorPages * pricePerPageColor) * copies;
    const roundedTotal = Math.round(fileTotal * 100) / 100;

    const paperLabel = paper === 'A3' ? ' A3' : paper === 'Legal' ? ' Legal' : '';
    let formulaStr = '';
    if (colorPages > 0 && bwPages > 0) {
      formulaStr = `${colorPages * copies} colour pgs × ₹${pricePerPageColor.toFixed(2)}${paperLabel} + ${bwPages * copies} B&W pgs × ₹${pricePerPageBW.toFixed(2)}${paperLabel}`;
    } else if (colorPages > 0) {
      formulaStr = `${colorPages * copies} pgs × ₹${pricePerPageColor.toFixed(2)}${paperLabel} (Colour) × ${copies} cop${copies > 1 ? 'ies' : 'y'}`;
    } else {
      formulaStr = `${bwPages * copies} pgs × ₹${pricePerPageBW.toFixed(2)}${paperLabel} (${sided === 'double' ? '2-2 Double-sided' : '1-1 Single-sided'}) × ${copies} cop${copies > 1 ? 'ies' : 'y'}`;
    }

    const detailStr = (colorPages > 0 && bwPages > 0)
      ? `${physicalPages} pages (${colorPages * copies} colour, ${bwPages * copies} B&W)${paperLabel ? ` · ${paper}` : ''} · ${sided === 'double' ? '2-2 Double-sided' : '1-1 Single-sided'}${nUp > 1 ? ` · ${nUp}-up` : ''}`
      : `${physicalPages} pages${paperLabel ? ` · ${paper}` : ''} · ${colorPages > 0 ? 'Colour' : 'B&W'} · ${sided === 'double' ? '2-2 Double-sided' : '1-1 Single-sided'}${nUp > 1 ? ` · ${nUp}-up` : ''}`;

    lines.push({
      id: file.id,
      name: file.name,
      qty: copies,
      unitPrice: Math.round((roundedTotal / copies) * 100) / 100,
      total: roundedTotal,
      detail: detailStr,
      formula: formulaStr
    });
    subtotal += roundedTotal;

    if (sided === 'single' && !s.booklet && physicalPages > 1) {
      const duplexTotal = (bwPages * (duplexRate * paperMult) + colorPages * (colourRate * paperMult)) * copies;
      const savings = roundedTotal - (Math.round(duplexTotal * 100) / 100);
      if (savings > potentialSavings) {
        potentialSavings = savings;
        savingsSource = 'printing double-sided';
      }
    }
  }

  for (const svc of (basket.services || [])) {
    if (svc.type === 'request' || (svc as any).category === 'typing_request' || (svc as any).category === 'typing' || (svc.price === 0 && (((svc as any).name || (svc as any).title || '').toLowerCase().includes('typing') || ((svc as any).name || (svc as any).title || '').toLowerCase().includes('resume')))) {
      quotePending = true;
      continue;
    }

    // Skip attached photo services if the photo sheet file is already directly priced
    if (svc.attachTo && basket.files.some(f => f.id === svc.attachTo && (f as any).isPhotoSheet)) {
      continue;
    }
    
    if (svc.price !== undefined) {
      const qty = (typeof svc.qty === 'number' && !isNaN(svc.qty) && svc.qty > 0) ? svc.qty : 1;
      const lineTotal = Math.round(svc.price * qty * 100) / 100;
      lines.push({
        id: svc.id,
        name: svc.name,
        qty,
        unitPrice: svc.price,
        total: lineTotal,
        detail: svc.detail || svc.type,
        formula: `${qty} qty × ₹${svc.price.toFixed(2)}`
      });
      subtotal += lineTotal;
    }
  }

  let rushFee = 0;
  if (basket.rush && config.rushEnabled) {
    rushFee = roundTo50Paise(subtotal * config.rates.rushSurcharge);
  }

  const gatewayFee = config.rates.gatewayFee || 0;
  const total = subtotal + rushFee + gatewayFee;

  let savingsTip = null;
  if (potentialSavings > 0) {
    savingsTip = `Save ₹${potentialSavings.toFixed(2)} by ${savingsSource}`;
  }

  return {
    lines,
    subtotal,
    rushFee,
    gatewayFee,
    total,
    savingsTip,
    quotePending
  };
}

export interface FilePrintDetails {
  colorPlan: {
    mode: 'bw' | 'colour' | 'color' | 'auto' | 'custom';
    colorPages: number[];
  };
  colorPrintedPages: number[];
  bwPrintedPages: number[];
  colorSheetCount: number;
  bwSheetCount: number;
  totalSheetCount: number;
}

export function computeFilePrintDetails(file: PrintFile): FilePrintDetails {
  const s = file.settings || ({} as any);
  const nUp = s.nUp ?? 1;
  const copies = s.copies ?? 1;
  const sided = s.sided ?? 'single';
  const range = s.range ?? 'all';
  const colorMode = s.colorPlan?.mode ?? s.colorMode ?? 'bw';

  const { pages: rawRangePages } = parsePageRange(range, file.pages || 1);
  const separatorSet = new Set<number>(((file as any).separatorPages as number[] | undefined) || []);
  const pages = separatorSet.size > 0
    ? rawRangePages.filter(p => !separatorSet.has(p))
    : rawRangePages;
  const colorSet = new Set<number>((s.colorPlan?.colorPages || (s as any).colorPages || []).filter((p: number) => !separatorSet.has(p)));

  const colorPrintedPages: number[] = [];
  const bwPrintedPages: number[] = [];
  let colorFaces = 0;
  let bwFaces = 0;

  for (let i = 0; i < pages.length; i += nUp) {
    const slot = pages.slice(i, i + nUp);
    const isSlotColor = (colorMode === 'color' || colorMode === 'colour')
      ? true
      : colorMode === 'bw'
        ? false
        : colorMode === 'custom'
          ? slot.some(p => colorSet.has(p))
          : (file.colorPages ? slot.some(p => p <= file.colorPages) : false);

    if (isSlotColor) {
      colorFaces++;
      slot.forEach(p => colorPrintedPages.push(p));
    } else {
      bwFaces++;
      slot.forEach(p => bwPrintedPages.push(p));
    }
  }

  const totalFaces = colorFaces + bwFaces;
  const totalSheetCount = sided === 'double' ? Math.ceil(totalFaces / 2) * copies : totalFaces * copies;
  const colorSheetCount = sided === 'double' ? Math.ceil(colorFaces / 2) * copies : colorFaces * copies;
  const bwSheetCount = Math.max(0, totalSheetCount - colorSheetCount);

  return {
    colorPlan: {
      mode: colorMode as any,
      colorPages: Array.from(colorSet)
    },
    colorPrintedPages,
    bwPrintedPages,
    colorSheetCount,
    bwSheetCount,
    totalSheetCount
  };
}
