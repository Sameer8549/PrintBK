import { describe, it, expect } from 'vitest';
import { basketToOrderItems } from './orderItems';
import { resolveSelectedPagesCount } from './parsePageRange';
import { OrderItemSchema, PhotoSpecsSchema, Basket } from './schemas';
import { defaultShopConfig } from './defaultConfig';

describe('basketToOrderItems', () => {
  it('converts pure B&W document into typed document_bw item with operator instructions', () => {
    const basket: Basket = {
      files: [{
        id: 'file-1',
        name: 'Report_2026.pdf',
        size: 1024,
        type: 'pdf',
        pages: 10,
        colorPages: 0,
        colorDetection: 'done',
        settings: {
          copies: 2,
          colorMode: 'bw',
          sided: 'double',
          paper: 'A4',
          orientation: 'portrait',
          nUp: 2,
          layout: 'standard',
          pageRotations: {},
          booklet: false,
          range: 'all'
        }
      }],
      services: [],
      rush: false
    };

    const items = basketToOrderItems(basket, defaultShopConfig);
    expect(items).toHaveLength(1);

    const doc = items[0];
    expect(doc.type).toBe('document_bw');
    expect(doc.title).toBe('Report_2026.pdf');
    expect(doc.quantity).toBe(2);
    expect(doc.specifications.sides).toBe('double');
    expect(doc.specifications.duplexEdge).toBe('long');
    expect(doc.specifications.nUp).toBe(2);
    expect(doc.printInstructions).toContain('A4, B&W, 2-sided, long-edge, 2-up, 2 copies');
    expect(doc.computedPricing.lineTotal).toBeGreaterThan(0);
    expect(doc.computedPricing.colourSubtotal).toBe(0);

    // Schema validation
    expect(() => OrderItemSchema.parse(doc)).not.toThrow();
  });

  it('converts custom colour document into single document_colour item with colorPlan and dual page counts', () => {
    const basket: Basket = {
      files: [{
        id: 'file-2',
        name: 'Thesis.pdf',
        size: 2048,
        type: 'pdf',
        pages: 20,
        colorPages: 0,
        colorDetection: 'done',
        settings: {
          copies: 1,
          colorMode: 'custom',
          colorPlan: {
            mode: 'custom',
            colorPages: [1, 5, 10]
          },
          sided: 'single',
          paper: 'A4',
          orientation: 'portrait',
          nUp: 1,
          layout: 'standard',
          pageRotations: {},
          booklet: false,
          range: 'all'
        }
      }],
      services: [],
      rush: false
    };

    const items = basketToOrderItems(basket, defaultShopConfig);
    expect(items).toHaveLength(1);

    const doc = items[0];
    expect(doc.type).toBe('document_colour');
    expect(doc.specifications.colourPagesCount).toBe(3);
    expect(doc.specifications.bwPagesCount).toBe(17);
    expect(doc.specifications.colorPlan.colorPages).toEqual([1, 5, 10]);
    expect(doc.printInstructions).toContain('Colour (3 colour, 17 B&W)');
    expect(doc.printInstructions).toContain('1-sided');
    expect(doc.computedPricing.colourSubtotal).toBe(3 * 8.00); // 3 * 8 = 24
    expect(doc.computedPricing.bwSubtotal).toBe(17 * 1.50);    // 17 * 1.50 = 25.5
    expect(doc.computedPricing.lineTotal).toBe(49.50);

    // Schema validation
    expect(() => OrderItemSchema.parse(doc)).not.toThrow();
  });

  it('converts all auxiliary services into typed items with human-readable operator instructions', () => {
    const basket: Basket = {
      files: [],
      services: [
        {
          id: 'srv-photo-1',
          type: 'addon',
          name: 'Passport Photo Print',
          detail: 'Passport size, glossy',
          qty: 8,
          price: 10
        },
        {
          id: 'srv-bind-1',
          type: 'addon',
          name: 'Spiral Binding',
          detail: '50 pages, color cover',
          qty: 1,
          price: 45
        },
        {
          id: 'srv-lam-1',
          type: 'addon',
          name: 'A4 Lamination',
          detail: 'A4, thick',
          qty: 2,
          price: 30
        },
        {
          id: 'srv-scan-1',
          type: 'addon',
          name: 'Document Scanning',
          detail: '600 DPI, colour, pdf via whatsapp',
          qty: 5,
          price: 5
        },
        {
          id: 'srv-copy-1',
          type: 'walkin',
          name: 'Photocopy',
          detail: 'double-sided, colour',
          qty: 10,
          price: 15
        },
        {
          id: 'srv-typ-1',
          type: 'request',
          name: 'Tamil to English Typing',
          detail: 'Urgent project report format',
          counterNote: 'Include table of contents',
          qty: 4,
          price: 50
        }
      ],
      rush: false
    };

    const items = basketToOrderItems(basket, defaultShopConfig);
    expect(items).toHaveLength(6);

    // 1. Photo
    expect(items[0].type).toBe('photo');
    expect(items[0].specifications.size).toBe('passport');
    expect(items[0].specifications.copies).toBe(8);
    expect(items[0].specifications.paperType).toBe('glossy');
    expect(items[0].printInstructions).toBe('Photo print (passport), 8 copies, glossy');

    // 2. Binding
    expect(items[1].type).toBe('binding');
    expect(items[1].specifications.kind).toBe('spiral');
    expect(items[1].specifications.pageCount).toBe(50);
    expect(items[1].specifications.colorCover).toBe(true);
    expect(items[1].printInstructions).toBe('Spiral binding (50 pages, color cover)');

    // 3. Lamination
    expect(items[2].type).toBe('lamination');
    expect(items[2].specifications.size).toBe('A4');
    expect(items[2].specifications.thickness).toBe('thick');
    expect(items[2].specifications.quantity).toBe(2);
    expect(items[2].printInstructions).toBe('A4 lamination (thick), 2 pcs');

    // 4. Scanning
    expect(items[3].type).toBe('scanning');
    expect(items[3].specifications.pages).toBe(5);
    expect(items[3].specifications.dpi).toBe(600);
    expect(items[3].specifications.colour).toBe('colour');
    expect(items[3].specifications.format).toBe('pdf');
    expect(items[3].specifications.delivery).toBe('whatsapp');
    expect(items[3].printInstructions).toBe('Scan 5 pages at 600 DPI (colour, pdf via whatsapp)');

    // 5. Photocopy
    expect(items[4].type).toBe('photocopy');
    expect(items[4].specifications.pages).toBe(10);
    expect(items[4].specifications.sides).toBe('double');
    expect(items[4].specifications.colour).toBe('colour');
    expect(items[4].printInstructions).toBe('Photocopy 10 pages (colour, 2-sided)');

    // 6. Typing / Custom
    expect(items[5].type).toBe('typing_custom');
    expect(items[5].specifications.urgency).toBe('urgent');
    expect(items[5].specifications.notes).toBe('Include table of contents');
    expect(items[5].printInstructions).toBe('Typing / Custom service: Tamil to English Typing (4 pages estimated)');

    // Ensure all 6 items parse under OrderItemSchema
    for (const it of items) {
      expect(() => OrderItemSchema.parse(it)).not.toThrow();
    }
  });

  it('rejects malformed items under OrderItemSchema', () => {
    // Missing required fields
    expect(() => OrderItemSchema.parse({
      id: 'bad-1',
      type: 'invalid_service_type',
      title: 'Bad'
    })).toThrow();

    // Invalid enum in specifications
    expect(() => OrderItemSchema.parse({
      id: 'bad-2',
      type: 'photo',
      title: 'Photo',
      quantity: 1,
      specifications: { size: 'unknown_size' },
      computedPricing: { unitPrice: 10, lineTotal: 10 },
      printInstructions: 'Photo'
    })).not.toThrow(); // specifications is flexible map on OrderItemSchema, but PhotoSpecsSchema rejects it:
    
    // Test individual specs schema rejection:
    expect(() => PhotoSpecsSchema.parse({ size: 'unknown_size' })).toThrow();
  });

  it('uses custom page range count instead of full PDF page count and preserves merged segments', () => {
    expect(resolveSelectedPagesCount({ pages: 40, settings: { range: '1-5' } })).toBe(5);
    expect(resolveSelectedPagesCount({ pages: 40, range: '2, 10-12' })).toBe(4);
    expect(resolveSelectedPagesCount({ pages: 42, separatorPages: [4, 9], settings: { range: 'all' } })).toBe(40);

    const basket: Basket = {
      files: [{
        id: 'range-file-1',
        name: 'Textbook_40p.pdf',
        size: 4096,
        type: 'pdf',
        pages: 40,
        colorPages: 0,
        colorDetection: 'done',
        settings: {
          copies: 1,
          colorMode: 'bw',
          sided: 'double',
          paper: 'A4',
          orientation: 'portrait',
          nUp: 1,
          layout: 'standard',
          pageRotations: {},
          range: '1-5',
        },
        cloudId: 'cloud-range-1',
        mergedSegments: [
          { name: 'Unit1.pdf', startPage: 1, endPage: 3 },
          { name: 'Notes.docx', startPage: 4, endPage: 5 },
        ],
        isMergedDocument: true,
        separatorPages: [],
      } as any],
      photos: [],
      services: [],
    };

    const items = basketToOrderItems(basket, defaultShopConfig);
    expect(items).toHaveLength(1);
    expect(items[0].specifications.pages).toBe(5);
    expect(items[0].specifications.selectedPagesCount).toBe(5);
    expect(items[0].specifications.fullFilePages).toBe(40);
    expect(items[0].specifications.mergedSegments).toHaveLength(2);
    expect(items[0].specifications.isMergedDocument).toBe(true);

    // Multi-file B&W batch also preserves custom ranges + mergedSegments in specifications.files
    const batchBasket: Basket = {
      files: [
        basket.files[0],
        {
          id: 'range-file-2',
          name: 'Extra_12p.pdf',
          size: 2048,
          type: 'pdf',
          pages: 12,
          colorPages: 0,
          colorDetection: 'done',
          settings: {
            copies: 1,
            colorMode: 'bw',
            sided: 'double',
            paper: 'A4',
            orientation: 'portrait',
            nUp: 1,
            layout: 'standard',
            pageRotations: {},
            range: '2-4',
          },
          cloudId: 'cloud-range-2',
        } as any,
      ],
      services: [],
    };
    const batchItems = basketToOrderItems(batchBasket, defaultShopConfig);
    expect(batchItems).toHaveLength(1);
    expect(batchItems[0].specifications.pages).toBe(8);
    expect(batchItems[0].specifications.selectedPagesCount).toBe(8);
    expect(batchItems[0].specifications.files?.[0]?.pages).toBe(5);
    expect(batchItems[0].specifications.files?.[0]?.fullFilePages).toBe(40);
    expect(batchItems[0].specifications.files?.[0]?.mergedSegments).toHaveLength(2);
    expect(batchItems[0].specifications.files?.[1]?.pages).toBe(3);
    expect(batchItems[0].specifications.files?.[1]?.fullFilePages).toBe(12);
  });

  it('preserves B&W colorMode for A4 paper photo separately from 4x6 passport photos', () => {
    const basket: Basket = {
      files: [
        {
          id: 'a4-bw-photo',
          name: 'ScanDoc_A4.png',
          size: 2048,
          type: 'image',
          pages: 1,
          colorPages: 0,
          isPhotoSheet: true,
          cloudId: 'cloud-a4-bw',
          settings: {
            copies: 1,
            colorMode: 'bw',
            sided: 'single',
            paper: 'A4',
            photoLayout: 'A4 Single',
            orientation: 'portrait',
            nUp: 1,
            layout: 'standard',
            pageRotations: {},
          },
        } as any,
        {
          id: 'passport-4x6',
          name: 'Passport_Face.jpg',
          size: 1024,
          type: 'image',
          pages: 1,
          colorPages: 1,
          isPhotoSheet: true,
          cloudId: 'cloud-passport',
          settings: {
            copies: 1,
            colorMode: 'colour',
            sided: 'single',
            paper: '4x6',
            photoLayout: 'Passport 8-up',
            orientation: 'landscape',
            nUp: 1,
            layout: 'standard',
            pageRotations: {},
          },
        } as any,
      ],
      services: [],
    };

    const items = basketToOrderItems(basket, defaultShopConfig);
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe('photo');
    expect(items[0].specifications.paper).toBe('A4');
    expect(items[0].specifications.colorMode).toBe('bw');
    expect(items[1].type).toBe('photo');
    expect(items[1].specifications.paper).toBe('4x6');
    expect(items[1].specifications.size).toBe('passport');
    expect(items[1].specifications.colorMode).toBe('colour');
  });

  it('routes B&W Passport photo cleanly with bwSubtotal and separates mixed Report colour/bw files', () => {
    const basket: Basket = {
      files: [
        {
          id: 'passport-bw-1',
          name: 'Passport_BW.jpg',
          size: 1024,
          type: 'image',
          pages: 1,
          colorPages: 0,
          isPhotoSheet: true,
          cloudId: 'cloud-passport-bw',
          settings: {
            copies: 1,
            colorMode: 'bw',
            sided: 'single',
            paper: '4x6',
            photoLayout: 'Passport 8-up',
            orientation: 'landscape',
            nUp: 1,
            layout: 'standard',
            pageRotations: {},
          },
        } as any,
        {
          id: 'rep-bw-1',
          name: 'Report_Body.pdf',
          size: 2048,
          type: 'pdf',
          pages: 10,
          colorPages: 0,
          isReport: true,
          cloudId: 'cloud-rep-bw',
          settings: {
            copies: 1,
            colorMode: 'bw',
            sided: 'double',
            paper: 'A4',
            orientation: 'portrait',
            nUp: 1,
            layout: 'standard',
            pageRotations: {},
            range: '1-4',
          },
        } as any,
        {
          id: 'rep-col-1',
          name: 'Report_Charts.pdf',
          size: 2048,
          type: 'pdf',
          pages: 8,
          colorPages: 8,
          isReport: true,
          cloudId: 'cloud-rep-col',
          settings: {
            copies: 1,
            colorMode: 'color',
            sided: 'single',
            paper: 'A4',
            orientation: 'portrait',
            nUp: 1,
            layout: 'standard',
            pageRotations: {},
            range: '2-4',
          },
        } as any,
      ],
      services: [],
    };

    const items = basketToOrderItems(basket, defaultShopConfig);
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe('photo');
    expect(items[0].specifications.size).toBe('passport');
    expect(items[0].specifications.colorMode).toBe('bw');
    expect(items[0].computedPricing.bwSubtotal).toBeGreaterThan(0);
    expect(items[0].computedPricing.colourSubtotal).toBe(0);

    const rep = items[1];
    expect(rep.type).toBe('report');
    expect(rep.specifications.pages).toBe(7); // 4 + 3 selected pages
    expect(rep.specifications.bwPagesCount).toBe(4);
    expect(rep.specifications.colourPagesCount).toBe(3);
    expect(rep.specifications.files?.[0]?.colorMode).toBe('bw');
    expect(rep.specifications.files?.[0]?.range).toBe('1-4');
    expect(rep.specifications.files?.[1]?.colorMode).toBe('color');
    expect(rep.specifications.files?.[1]?.range).toBe('2-4');
  });
});
