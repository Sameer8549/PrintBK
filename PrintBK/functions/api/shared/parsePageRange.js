"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parsePageRange = parsePageRange;
exports.resolveSelectedPagesCount = resolveSelectedPagesCount;
function parsePageRange(text, pageCount) {
    const t = text.trim().toLowerCase();
    if (t === 'all' || t === '') {
        return { pages: Array.from({ length: pageCount }, (_, i) => i + 1), message: 'All pages' };
    }
    if (t === 'last') {
        return { pages: [pageCount], message: `Page ${pageCount}` };
    }
    if (t.startsWith('last ')) {
        const num = parseInt(t.replace('last ', ''), 10);
        if (!isNaN(num) && num > 0) {
            const start = Math.max(1, pageCount - num + 1);
            const arr = Array.from({ length: pageCount - start + 1 }, (_, i) => start + i);
            return { pages: arr, message: `Last ${arr.length} pages` };
        }
    }
    let normalized = text
        .toLowerCase()
        .replace(/pages?/g, '')
        .replace(/ and /g, ',')
        .replace(/ to /g, '-')
        .replace(/–/g, '-') // en-dash
        .replace(/\.\./g, '-')
        .replace(/;/g, ',')
        .replace(/\s+/g, '');
    const parts = normalized.split(',').map(p => p.trim()).filter(Boolean);
    const pageSet = new Set();
    let hasInvalid = false;
    for (const part of parts) {
        if (part.includes('-')) {
            const idx = part.indexOf('-');
            const leftStr = part.slice(0, idx);
            const rightStr = part.slice(idx + 1);
            let start = leftStr === '' ? 1 : parseInt(leftStr, 10);
            let end = rightStr === '' ? pageCount : parseInt(rightStr, 10);
            if (isNaN(start) || isNaN(end)) {
                hasInvalid = true;
                continue;
            }
            if (start > end) {
                const temp = start;
                start = end;
                end = temp;
            }
            start = Math.max(1, start);
            end = Math.min(pageCount, end);
            if (start > pageCount) {
                hasInvalid = true;
                continue;
            }
            for (let i = start; i <= end; i++) {
                pageSet.add(i);
            }
        }
        else {
            const num = parseInt(part, 10);
            if (!isNaN(num) && num >= 1 && num <= pageCount) {
                pageSet.add(num);
            }
            else {
                hasInvalid = true;
            }
        }
    }
    const pages = Array.from(pageSet).sort((a, b) => a - b);
    if (pages.length === 0) {
        return { pages: [], message: 'Invalid range' };
    }
    let msg = `${pages.length} page${pages.length > 1 ? 's' : ''}`;
    if (pages.length === pageCount)
        msg = 'All pages';
    if (hasInvalid)
        msg += ' (some parts ignored)';
    return { pages, message: msg };
}
/**
 * Resolves the effective billable/printable page count for any file/order specification,
 * honoring custom page ranges and excluding any non-printable separator indices.
 */
function resolveSelectedPagesCount(specOrFile) {
    if (!specOrFile || typeof specOrFile !== 'object')
        return 1;
    const s = specOrFile.settings && typeof specOrFile.settings === 'object' ? specOrFile.settings : specOrFile;
    const filesArr = Array.isArray(specOrFile.files) ? specOrFile.files : null;
    if (filesArr && filesArr.length > 0 && !specOrFile.isMergedDocument) {
        const sum = filesArr.reduce((acc, f) => acc + resolveSelectedPagesCount(f), 0);
        if (sum > 0)
            return sum;
    }
    const rawRange = String(s.range ?? specOrFile.range ?? '').trim();
    const fullTotal = Math.max(1, Number(specOrFile.fullFilePages ||
        specOrFile.totalFilePages ||
        s.fullFilePages ||
        specOrFile.pages ||
        specOrFile.pageCount ||
        specOrFile.pagesTotal ||
        1));
    const sepList = Array.isArray(specOrFile.separatorPages)
        ? specOrFile.separatorPages
        : (Array.isArray(s.separatorPages) ? s.separatorPages : []);
    const sepSet = sepList.length > 0 ? new Set(sepList) : null;
    if (rawRange && rawRange.toLowerCase() !== 'all' && rawRange.toLowerCase() !== 'custom') {
        const parsed = parsePageRange(rawRange, fullTotal).pages;
        const filtered = sepSet ? parsed.filter((p) => !sepSet.has(p)) : parsed;
        if (filtered.length > 0)
            return filtered.length;
    }
    const explicitSelected = Number(specOrFile.selectedPagesCount ||
        s.selectedPagesCount ||
        specOrFile.contentPages ||
        s.contentPages ||
        specOrFile.pagesTotal ||
        s.pagesTotal ||
        0);
    if (explicitSelected > 0)
        return explicitSelected;
    const fallback = Number(specOrFile.pageCount || specOrFile.pages || 1);
    return Math.max(1, fallback - (sepSet ? sepSet.size : 0));
}
