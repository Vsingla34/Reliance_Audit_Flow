// ─────────────────────────────────────────────────────────────────────────────
// RSO (settlement of expired stock) — calculation engine.
// Follows the "Standard Operating Procedure – RSO working" step by step.
// Pure functions only (no React / no database) so the logic can be tested alone.
// ─────────────────────────────────────────────────────────────────────────────

export interface RsoAuditLine {
    distCode: string;
    distName: string;
    state: string;
    article: string;
    brandPack: string;
    category: string;
    totalIncl: number;     // Total audited value incl. GST
    pdValue: number;       // Primary damage value (excluded from RSO)
    qty?: number;          // audited qty (damaged + non-saleable + BBD)
    pdQty?: number;        // primary-damage qty (excluded from RSO)
    expDate?: string | null;
}

export interface RsoDumpRow {
    distCode: string;
    distName: string;
    article: string;
    itemName: string;
    category: string;
    qty: number;
    value: number;         // Billed value incl. GST
    date: string;          // ISO yyyy-mm-dd
    plant: string;
    doc: string;
    rate?: number;        // per-unit rate taken from the sales dump (when given it is used instead of value ÷ qty)
}

export interface RsoDeduction { category?: string; article?: string; pct: number; }

export interface RsoRow {
    custCode: string;
    anchorName: string;
    distName: string;
    state: string;
    plant: string;
    doc: string;
    date: string;
    article: string;
    brandPack: string;
    category: string;
    billedQty: number;
    rate: number;          // invoice rate incl. GST
    billedValue: number;
    rsoValue: number;      // Q
    addDel: number;        // S
    remarks: 'Adjusted' | 'Partially Adjusted' | 'Ok';
    added: boolean;        // invoice line added for settlement
}

export interface RsoLinesResult {
    lines: RsoAuditLine[];
    rsoByLine: number[];           // RSO value of each line (at the audit rate)
    rsoQtyByLine: number[];        // RSO qty of each line (after deduction %)
    deductionByLine: number[];
    skippedOld: number;            // expiry before the cut-off year
    skippedNoDate: number;         // no expiry date
    noDeductionArticles: string[]; // lines for which no deduction % matched (treated as 0)
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const floor2 = (n: number) => Math.floor(n * 100 + 1e-6) / 100;

/** "Stills" / "STILL" → "still", "Water" → "water" … */
export function catKey(c: string): string {
    const k = (c || '').toLowerCase().replace(/[^a-z]/g, '');
    return k.endsWith('s') && k !== 'csd' ? k.slice(0, -1) : k;
}
/** Categories that may be combined when invoices of one category are not enough. */
function catGroup(k: string): string[] {
    if (k === 'csd' || k === 'energy') return ['csd', 'energy'];
    if (k === 'still' || k === 'water') return ['still', 'water'];
    return [k];
}

export function expiryYear(d?: string | null): number | null {
    if (!d) return null;
    const m = String(d).match(/(\d{4})/);
    if (m && /^\d{4}-/.test(String(d))) return +m[1];
    const dt = new Date(d as string);
    return isNaN(dt.getTime()) ? null : dt.getFullYear();
}

// ── Steps 1–2: RSO value per audited line ──────────────────────────────────────
export function buildRsoLines(
    items: RsoAuditLine[], deductions: RsoDeduction[], minExpiryYear = 2025,
): RsoLinesResult {
    const byArticle = new Map<string, number>();
    const byCategory = new Map<string, number>();
    deductions.forEach(d => {
        if (d.article) byArticle.set(String(d.article).trim(), d.pct);
        else if (d.category) byCategory.set(catKey(d.category), d.pct);
    });

    const out: RsoLinesResult = { lines: [], rsoByLine: [], rsoQtyByLine: [], deductionByLine: [], skippedOld: 0, skippedNoDate: 0, noDeductionArticles: [] };
    const missing = new Set<string>();
    for (const it of items) {
        const y = expiryYear(it.expDate);
        if (y === null) { out.skippedNoDate++; continue; }
        if (y < minExpiryYear) { out.skippedOld++; continue; }
        const base = round2(it.totalIncl - it.pdValue);          // total incl. GST − primary damage
        if (base <= 0) continue;
        let pct = byArticle.get(String(it.article).trim());
        if (pct === undefined) pct = byCategory.get(catKey(it.category));
        if (pct === undefined) { pct = 0; missing.add(it.article); }
        const ded = round2(base * pct / 100);
        out.lines.push(it);
        out.deductionByLine.push(ded);
        out.rsoByLine.push(round2(base - ded));
        const qtyBase = Math.max(0, (it.qty ?? 0) - (it.pdQty ?? 0));
        out.rsoQtyByLine.push(Math.round(qtyBase * (1 - pct / 100) * 10000) / 10000);
    }
    out.noDeductionArticles = [...missing];
    return out;
}

// ── Steps 3–7: match invoices and settle ───────────────────────────────────────
interface Inv extends RsoDumpRow { rate: number; used: number; usedQty: number; usedInRows: boolean; }

export interface RsoResult {
    rows: RsoRow[];
    status: 'Complete' | 'Insufficient invoices for settlement';
    balance: number;       // value that could not be placed on invoices (0 when complete)
    totalRso: number;
}

export function buildRso(
    anchorName: string, lines: RsoAuditLine[], rsoValues: number[], dump: RsoDumpRow[], rsoQtys: number[] = [],
): RsoResult {
    // Invoice pool: only real sales (positive qty & value). Returns / zero rows are ignored.
    const pool: Inv[] = dump
        .filter(d => d.qty > 0 && d.value > 0)
        .map(d => ({ ...d, rate: d.rate && d.rate > 0 ? d.rate : d.value / d.qty, used: 0, usedQty: 0, usedInRows: false }));
    // Preference: largest billed value, then newest, then oldest (stable by doc number).
    const cmp = (a: Inv, b: Inv) =>
        b.value - a.value || (b.date > a.date ? 1 : b.date < a.date ? -1 : 0) || (a.doc > b.doc ? 1 : -1);
    pool.sort(cmp);

    // Step 4 — every article appears once: consolidate RSO value per article
    const consolidated = new Map<string, { line: RsoAuditLine; value: number; qty: number }>();
    lines.forEach((l, i) => {
        const c = consolidated.get(l.article);
        const q = rsoQtys[i] ?? 0;
        if (c) { c.value = round2(c.value + rsoValues[i]); c.qty += q; }
        else consolidated.set(l.article, { line: l, value: rsoValues[i], qty: q });
    });

    const rows: RsoRow[] = [];
    const mkRow = (l: RsoAuditLine, inv: Inv | null, q: number, add: number, remarks: RsoRow['remarks'], added: boolean): RsoRow => ({
        custCode: inv?.distCode || l.distCode, anchorName,
        distName: inv?.distName || l.distName, state: l.state,
        plant: inv?.plant || '', doc: inv?.doc || '', date: inv?.date || '',
        article: l.article, brandPack: l.brandPack || inv?.itemName || '', category: l.category,
        billedQty: inv?.qty || 0, rate: inv?.rate || 0, billedValue: inv?.value || 0,
        rsoValue: q, addDel: add, remarks, added,
    });

    const excess = new Map<string, number>();       // category key → value taken off, to be re-placed
    const addExcess = (k: string, v: number) => excess.set(k, round2((excess.get(k) || 0) + v));

    for (const { line, value, qty } of consolidated.values()) {
        if (value <= 0) continue;
        const k = catKey(line.category);
        const invs = pool.filter(p => p.article === line.article);
        if (invs.length === 0 || qty <= 0) {
            // Step 5 — no invoice in the sales dump → Add/Del = −RSO value
            rows.push(mkRow(line, null, value, -value, 'Adjusted', false));
            addExcess(k, value);
            continue;
        }
        // Invoice-quantity based: the audited qty is settled against the invoice qty,
        // and every value is qty × the INVOICE rate (not the audit rate).
        let remQty = qty;
        const mine: { inv: Inv; qty: number }[] = [];
        for (const inv of invs) {
            if (remQty <= 1e-6) break;
            const cap = inv.qty - inv.usedQty;
            if (cap <= 1e-6) continue;
            const take = Math.min(remQty, cap);
            inv.usedQty += take; inv.used = round2(inv.usedQty * inv.rate); inv.usedInRows = true;
            remQty -= take;
            mine.push({ inv, qty: take });
        }
        if (mine.length === 0) {
            rows.push(mkRow(line, null, value, -value, 'Adjusted', false));
            addExcess(k, value);
            continue;
        }
        // RSO Value (Q) = the ACTUAL audited value (audited qty × audit value incl. GST, less primary damage / deduction).
        // With several invoices the WHOLE audited value sits on the FIRST invoice row; the next rows carry only the positive
        // Add/Del they settle. What is settled on each invoice (revised value) is settled qty × that invoice's own rate
        // (billed value ÷ billed qty of the RSO table), so Revised RSO Value = the billed value of what the invoice covers.
        const lastRate = mine[mine.length - 1].inv.rate;
        const settle = mine.map(m => round2(m.qty * m.inv.rate));
        mine.forEach((m, idx) => {
            if (idx === 0) {
                const notOnFirst = round2(value - settle[0]);                    // part of the audited value not settled on invoice 1
                rows.push(mkRow(line, m.inv, value, notOnFirst > 0.005 ? -notOnFirst : 0, remQty > 1e-6 ? 'Partially Adjusted' : 'Ok', false));
            } else {
                rows.push(mkRow(line, m.inv, 0, settle[idx], 'Ok', false));
            }
        });
        if (remQty > 1e-6) addExcess(k, round2(remQty * (value / qty)));     // audited value of the qty beyond every invoice → re-place elsewhere
    }

    // ── Step 7 — move the value taken off onto lines with spare invoice quantity ───
    const spareOf = (r: RsoRow) => {
        // value that can still be added without the revised qty exceeding billed qty
        const u = r.rsoValue + r.addDel;
        return Math.max(0, floor2(r.billedQty * r.rate - u - 0.01));
    };
    const place = (k: string, groupKeys: string[]) => {
        let rem = excess.get(k) || 0;
        if (rem <= 0.004) return;
        // 1) lines already in the sheet (same category set), largest invoice first
        const cands = rows
            .filter(r => r.billedQty > 0 && groupKeys.includes(catKey(r.category)))
            .sort((a, b) => b.billedValue - a.billedValue || (b.date > a.date ? 1 : b.date < a.date ? -1 : 0));
        for (const r of cands) {
            if (rem <= 0.004) break;
            const sp = spareOf(r);
            if (sp <= 0) continue;
            const put = Math.min(rem, sp);
            r.addDel = round2(r.addDel + put);
            rem = round2(rem - put);
        }
        // 2) additional invoices from the sales dump (same Anchor, same category set)
        if (rem > 0.004) {
            for (const inv of pool) {
                if (rem <= 0.004) break;
                if (inv.usedInRows || !groupKeys.includes(catKey(inv.category))) continue;
                const put = Math.min(rem, floor2(inv.value - 0.01));
                if (put <= 0) continue;
                const l: RsoAuditLine = {
                    distCode: inv.distCode, distName: inv.distName, state: rows[0]?.state || '', article: inv.article,
                    brandPack: inv.itemName, category: inv.category, totalIncl: 0, pdValue: 0,
                };
                const nr = mkRow(l, inv, 0, put, 'Ok', true); nr.brandPack = '';   // reference sheet leaves Brand Pack blank on added invoices
                rows.push(nr);
                inv.usedInRows = true; inv.used = inv.value;
                rem = round2(rem - put);
            }
        }
        excess.set(k, rem);
    };
    const cats = [...excess.keys()];
    // pass 1 — within the same category
    cats.forEach(k => place(k, [k]));
    // pass 2 — still short: CSD+Energy / Stills+Water may be combined
    cats.forEach(k => { if ((excess.get(k) || 0) > 0.004) place(k, catGroup(k)); });

    const balance = round2([...excess.values()].reduce((s, v) => s + v, 0));
    const totalRso = round2(rows.reduce((s, r) => s + r.rsoValue, 0));
    return { rows, status: balance > 0.01 ? 'Insufficient invoices for settlement' : 'Complete', balance, totalRso };
}


// ─────────────────────────────────────────────────────────────────────────────
// Invoice pool from the RSO working table (billing document / date / invoice qty)
// + the sales dump (article and rate). The sales dump rows are merged per party/article,
// so the rate is merged value ÷ merged qty, and every invoice is valued at qty × that rate.
// ─────────────────────────────────────────────────────────────────────────────
export interface RsoInvoiceRaw {
    doc: string; type: string; date: string; qty: number; party: string;
    materialNo?: string | null; billedValue?: number | null; category?: string | null; itemName?: string | null;
}
export interface RsoMergedDump {
    party: string; item: string; itemName: string; category: string; qty: number; value: number; doc: string; plant: string;
    rate?: number;         // the stored rate column of the sales dump row
}

export function buildInvoicePool(
    invoices: RsoInvoiceRaw[], dump: RsoMergedDump[], nameByCode: Map<string, string>, catByArticle: Record<string, string>,
): { pool: RsoDumpRow[]; assumed: number; unmatched: number; returnsSkipped: number; noValue: number } {
    const out: RsoDumpRow[] = [];
    let assumed = 0, unmatched = 0, returnsSkipped = 0, noValue = 0;
    const parties = [...new Set(invoices.map(i => i.party))];
    for (const party of parties) {
        // merged article table for this party
        const mats = new Map<string, { qty: number; value: number; itemName: string; category: string; plant: string; left: number; rate: number; rateQty: number }>();
        dump.filter(d => d.party === party && d.qty > 0 && d.value > 0).forEach(d => {
            const m = mats.get(d.item) || { qty: 0, value: 0, itemName: d.itemName, category: d.category, plant: d.plant, left: 0, rate: 0, rateQty: 0 };
            m.qty += d.qty; m.value += d.value; m.left = m.qty;
            const r = d.rate && d.rate > 0 ? d.rate : d.value / d.qty;       // the sales dump's own Rate
            if (d.qty >= m.rateQty) { m.rate = r; m.rateQty = d.qty; }
            mats.set(d.item, m);
        });
        const docItem = new Map<string, string>();
        const docRate = new Map<string, number>();
        dump.filter(d => d.party === party && d.doc).forEach(d => { docItem.set(d.doc, d.item); if (d.qty > 0 && d.value > 0) docRate.set(d.doc, d.rate && d.rate > 0 ? d.rate : d.value / d.qty); });

        const mine = invoices.filter(i => i.party === party);
        const push = (i: RsoInvoiceRaw, item: string, value: number, plant: string, itemName: string, category: string, rate?: number) => {
            out.push({
                distCode: party, distName: nameByCode.get(party) || '', article: item, itemName,
                category: category || catByArticle[item] || '', qty: i.qty, value: round2(value), date: i.date, plant, doc: i.doc, rate,
            });
        };
        const rest: RsoInvoiceRaw[] = [];
        for (const i of mine) {
            if (!(i.qty > 0)) continue;
            if (/^ZR/i.test(i.type || '')) { returnsSkipped++; continue; }     // return documents are not invoices to settle on
            if (i.billedValue !== null && i.billedValue !== undefined && i.billedValue <= 0) { returnsSkipped++; continue; }   // credit / price-difference notes (negative value)
            // invoice value: the billed value (incl. GST) of the invoice itself when it is in the RSO working table
            const bv = i.billedValue !== null && i.billedValue !== undefined && i.billedValue > 0 ? i.billedValue : null;
            // Billed value / qty come from the RSO table; the RATE is the stored Rate of the sales dump table.
            if (bv === null) { noValue++; continue; }
            if (i.materialNo) { push(i, String(i.materialNo).trim(), bv, '', i.itemName || '', i.category || ''); continue; }
            const item = docItem.get(i.doc);
            const m = item ? mats.get(item) : undefined;
            if (item && m) { m.left -= i.qty; push(i, item, bv, m.plant, m.itemName, m.category, docRate.get(i.doc) ?? m.rate); continue; }
            rest.push(i);
        }
        // invoices whose own document was merged away in the sales dump
        rest.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        for (const i of rest) {
            if (mats.size === 0) { unmatched++; continue; }
            let item = '', best = -Infinity;
            for (const [k, m] of mats) if (m.left > best) { best = m.left; item = k; }
            const m = mats.get(item)!;
            m.left -= i.qty;
            if (mats.size > 1) assumed++;
            push(i, item, i.billedValue as number, m.plant, m.itemName, m.category, m.rate);
        }
    }
    return { pool: out, assumed, unmatched, returnsSkipped, noValue };
}