#!/usr/bin/env node
/*
 * Builds the Fabric Lakehouse mock data set.
 *
 *  1. Reads the mockup's gold tables (mockup/data/*.json).
 *  2. Generates the accounting source detail that the API will deliver:
 *       fact_sales            ← Sales API      (voucher lines: quantity, unit price, amount, VAT, cost of goods sold)
 *       fact_purchase         ← Purchase API   (voucher lines: quantity, actual price, FX; variance vs dim_material standard)
 *       fact_production       ← Production API (voucher lines: materials issued RM→WIP, products received WIP→FG)
 *       fact_expense_journal  ← Expenses API   (SG&A journal lines)
 *       src_pl_report         ← Profit/Loss API (report rows per month × department; feeds fact_financial scenario ACT)
 *  3. Checks that every detail table adds up exactly to fact_financial; any mismatch stops the build.
 *  4. Writes fabric/mock-data/<table>.csv and fabric/notebooks/01_load_mock_data.ipynb from ONE table spec,
 *     so the CSV columns and the notebook schemas can never drift apart.
 *
 * Run from the repo root:  node fabric/tools/generate-fabric-mock-data.mjs
 * SIMULATED DATA. Amounts in the detail tables are whole JPY; fact_financial stays in JPY millions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = path.join(ROOT, 'mockup', 'data');
const OUT_DATA = path.join(ROOT, 'fabric', 'mock-data');
const OUT_NB = path.join(ROOT, 'fabric', 'notebooks');
const read = (t) => JSON.parse(fs.readFileSync(path.join(SRC, `${t}.json`), 'utf8'));

/* ---------- helpers ---------- */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(20261201);
const rand = (lo, hi) => lo + (hi - lo) * rng();
const randInt = (lo, hi) => Math.floor(rand(lo, hi + 1));
const round2 = (v) => Math.round(v * 100) / 100;
/** JPY millions with 2 decimals → whole JPY (exact). */
const yen = (m) => Math.round(m * 100) * 10000;
/** Split an integer total into integer parts by weights (largest remainder); parts sum exactly to total. */
function splitInt(total, weights) {
  const sign = total < 0 ? -1 : 1, abs = Math.abs(total);
  const w = weights.map((x) => Math.max(0, x)); const sw = w.reduce((a, b) => a + b, 0) || 1;
  const raw = w.map((x) => (abs * x) / sw); const parts = raw.map(Math.floor);
  let rest = abs - parts.reduce((a, b) => a + b, 0);
  raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (rest > 0) { parts[i]++; rest--; } });
  return parts.map((p) => p * sign);
}
const pad = (n, w) => String(n).padStart(w, '0');
const ymd = (period, day) => `${String(period).slice(0, 4)}-${String(period).slice(4)}-${pad(day, 2)}`;
const lastDay = (period) => new Date(Number(String(period).slice(0, 4)), Number(String(period).slice(4)), 0).getDate();
const group = (rows, keyFn) => rows.reduce((m, r) => { const k = keyFn(r); (m[k] ||= []).push(r); return m; }, {});

/* ---------- inputs ---------- */
const FF = read('fact_financial');
const ACT = FF.filter((r) => r.scenario_id === 'ACT');
const PERIODS = [...new Set(ACT.map((r) => r.period_id))].sort((a, b) => a - b);

/* ---------- new dimensions ---------- */
const dim_material = [
  { material_id: 'M01', material_name: 'Steel bar', material_group: 'Metals', unit: 'kg', std_unit_price_jpy: 180 },
  { material_id: 'M02', material_name: 'Aluminium ingot', material_group: 'Metals', unit: 'kg', std_unit_price_jpy: 420 },
  { material_id: 'M03', material_name: 'Electronic components', material_group: 'Electronics', unit: 'pcs', std_unit_price_jpy: 350 },
  { material_id: 'M04', material_name: 'Resin pellets', material_group: 'Plastics', unit: 'kg', std_unit_price_jpy: 300 }
];
const dim_supplier = [
  { supplier_id: 'S01', supplier_name: 'Supplier A (steel import)', country: 'KR', is_import: true, supplier_type: 'CONTRACT' },
  { supplier_id: 'S02', supplier_name: 'Supplier B (domestic steel)', country: 'TH', is_import: false, supplier_type: 'CONTRACT' },
  { supplier_id: 'S03', supplier_name: 'Supplier C (aluminium & resin)', country: 'TH', is_import: false, supplier_type: 'CONTRACT' },
  { supplier_id: 'S04', supplier_name: 'Supplier D (electronics)', country: 'JP', is_import: true, supplier_type: 'CONTRACT' },
  { supplier_id: 'S05', supplier_name: 'Supplier E (spot broker)', country: 'TH', is_import: false, supplier_type: 'SPOT' }
];
const MAT = Object.fromEntries(dim_material.map((m) => [m.material_id, m]));

/* ---------- 1. fact_sales — shape of the Sales API ----------
 * One row per voucher line (VoucherNo SAL…, RowNo). Like the API:
 *   quantity × unit_price = sales_amount (TaxableAmount_Sc, excl. VAT) → revenue account (Goods_ac_Code)
 *   cost_amount = OutGoing_Amount (cost of the goods taken out of stock) → 5010
 *   total_amount = sales_amount + tax_amount (TotalAmount_Sc)
 * The last line of each customer × product × month absorbs rounding so totals still match the P&L exactly.
 */
const PRICE = { P01: 1000, P02: 1500, P03: 8000, P04: 6000, P05: 10000 };   // JPY per unit (P05 per service hour)
const UNIT = { P01: 'pcs', P02: 'pcs', P03: 'pcs', P04: 'pcs', P05: 'hour' };
const CUST_FACTOR = { C01: 1.0, C02: 0.98, C03: 1.02, C04: 0.95, C05: 0.94, C06: 0.96, C07: 0.95, C08: 0.97 };
const SALES_TRADE = { SL: ['AR001', 'TRADE DEBTOR'], OS: ['AR002', 'TRADE DEBTOR - EXPORT'] };
const VAT = { SL: 0.07, OS: 0 };                                                // domestic VAT 7 %, exports 0 %
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const acct = (p) => { const y = Math.floor(p / 100), m = p % 100; return m >= 4 ? [y, m - 3] : [y - 1, m + 9]; };   // April–March
const revKey = (r) => `${r.period_id}|${r.org_id}|${r.customer_id}|${r.product_id}`;
const revRows = group(ACT.filter((r) => r.account_id === '4010' || r.account_id === '4020'), revKey);
const costRows = group(ACT.filter((r) => r.account_id === '5010'), revKey);
const keys = [...new Set([...Object.keys(revRows), ...Object.keys(costRows)])].sort();

const fact_sales = [];
const salSeq = {};
const byCustMonth = group(keys, (k) => k.split('|').slice(0, 3).join('|'));   // period|org|customer
for (const cm of Object.keys(byCustMonth).sort()) {
  const [period, org, cust] = cm.split('|'); const p = Number(period);
  const [acctYear, acctTerm] = acct(p);
  const nInv = randInt(2, 3);
  const days = Array.from({ length: nInv }, (_, i) => Math.min(lastDay(p), Math.max(1, Math.round(((i + 0.5) * lastDay(p)) / nInv) + randInt(-2, 2))));
  const vouchers = days.map(() => { salSeq[p] = (salSeq[p] || 0) + 1; return `SAL${String(p).slice(2)}${pad(salSeq[p], 4)}`; });
  const rowNo = vouchers.map(() => 0);
  for (const k of byCustMonth[cm]) {
    const prod = k.split('|')[3];
    const rev = (revRows[k] || []).reduce((a, r) => a + yen(r.amount), 0);
    const cost = (costRows[k] || []).reduce((a, r) => a + yen(r.amount), 0);
    const account = (revRows[k] || [{ account_id: prod === 'P05' ? '4020' : '4010' }])[0].account_id;
    let price = PRICE[prod] * CUST_FACTOR[cust] * (1 + rand(-0.015, 0.015));
    if (cust === 'C03' && prod === 'P04' && p >= 202706) price *= 1.06;              // IS-008: higher-spec model, +6 % price
    price = Math.round(price);                                                       // list prices are whole JPY
    const targets = splitInt(rev, vouchers.map(() => rand(0.6, 1.4)));
    const lines = [];
    let used = 0;
    targets.forEach((t, i) => {
      if (t === 0) return;
      const last = i === targets.length - 1 || targets.slice(i + 1).every((x) => x === 0);
      if (!last) {
        const qty = Math.max(1, Math.round(t / price));
        lines.push({ i, qty, unitPrice: price, amount: qty * price }); used += qty * price;
      } else {
        const amount = rev - used;
        const qty = Math.max(1, Math.round(amount / price));
        lines.push({ i, qty, unitPrice: round6(amount / qty), amount });
      }
    });
    if (!lines.length && cost) lines.push({ i: 0, qty: 0, unitPrice: 0, amount: 0 });
    const costParts = splitInt(cost, lines.map((l) => l.qty || 1));
    lines.forEach((l, j) => {
      const tax = Math.round(l.amount * VAT[org]);
      const slipDate = ymd(p, days[l.i]);
      fact_sales.push({
        voucher_no: vouchers[l.i], row_no: ++rowNo[l.i], slip_date: slipDate, acct_year: acctYear, acct_term: acctTerm, period_id: p,
        org_id: org, trade_pattern_code: SALES_TRADE[org][0], trade_pattern_name: SALES_TRADE[org][1], approve_status: 'Approved',
        customer_id: cust, goods_code: prod, product_id: prod, goods_type_name: prod === 'P05' ? 'Service' : 'Products',
        revenue_account_id: account, warehouse_code: prod === 'P05' ? null : '100', unit: UNIT[prod],
        quantity: l.qty, unit_price_jpy: l.unitPrice, sales_amount_jpy: l.amount, tax_rate: VAT[org], tax_amount_jpy: tax,
        total_amount_jpy: l.amount + tax, cost_price_jpy: l.qty ? round6(costParts[j] / l.qty) : 0, cost_amount_jpy: costParts[j],
        currency_code: 'JPY', exchange_rate: 1, due_date: addDays(slipDate, 30), load_id: `LOAD-SALES-${p}`
      });
    });
  }
}

/* ---------- 2. fact_production (MF) — shape of the Production API ----------
 * The API returns production vouchers (VoucherNo PRO…, lines by RowNo). The trade pattern is set per voucher:
 *   prd01 "RM to WIP": materials issued from raw-material stock  → qty_out / out_amount
 *   prd02 "WIP to FG": finished products received into stock     → qty_in  / in_amount
 * Amounts are at standard cost. The API has no labour hours, so there are none here.
 * Yield story (IS-007): Line 1 products (P01, P02) use less material per good unit from May 2027.
 */
const BOM = { P01: { M01: 0.8 }, P02: { M02: 0.3, M04: 0.2 }, P03: { M01: 2.5, M03: 4 }, P04: { M02: 1.0, M03: 12 } };
const LINE = { P01: 'L1', P02: 'L1', P03: 'L2', P04: 'L2' };
const PRODS = ['P01', 'P02', 'P03', 'P04'];
const INV_ACCOUNT = { RM: 'CA017-1', FG: 'CA017-3' };   // CA017-2 = Work In Progress (from the API sample); RM/FG codes assumed
const TRADE = { prd01: 'RM to WIP', prd02: 'WIP to FG' };
const shippedBy = {};
fact_sales.filter((r) => r.product_id !== 'P05').forEach((r) => { const k = `${r.period_id}|${r.product_id}`; shippedBy[k] = (shippedBy[k] || 0) + r.quantity; });
const STD_COST = {};                                                   // standard cost per unit, from the sales data
for (const prod of PRODS) {
  const rows = fact_sales.filter((r) => r.product_id === prod);
  STD_COST[prod] = Math.round(rows.reduce((a, r) => a + r.cost_amount_jpy, 0) / rows.reduce((a, r) => a + r.quantity, 0));
}
const plan = {};                                                       // period → product → { good, yieldFactor }
const opening = {};
for (const p of PERIODS) {
  plan[p] = {};
  for (const prod of PRODS) {
    const shipped = shippedBy[`${p}|${prod}`] || 0;
    const open = opening[prod] ?? Math.round(shipped * 0.5);
    let close = Math.round(shipped * rand(0.42, 0.58));
    let good = shipped + close - open;
    if (good < 0) { good = 0; close = open - shipped; }
    const baseYield = LINE[prod] === 'L1' ? (p >= 202705 ? 0.955 : 0.92) : 0.96;
    plan[p][prod] = { good, y: baseYield + rand(-0.003, 0.003) };
    opening[prod] = close;
  }
}
const fact_production = [];
for (const p of PERIODS) {
  const [acctYear, acctTerm] = acct(p);
  let seq = 0;
  const weeks = [0, 1, 2, 3];
  const goodParts = Object.fromEntries(PRODS.map((prod) => [prod, splitInt(plan[p][prod].good, weeks.map(() => rand(0.8, 1.2)))]));
  for (const w of weeks) {
    const day = Math.min(lastDay(p), 5 + w * 7 + randInt(0, 2));
    for (const pattern of ['prd01', 'prd02']) {
      const voucher = `PRO${String(p).slice(2)}${pad(++seq, 4)}`;
      let row = 0;
      const base = { voucher_no: voucher, slip_date: ymd(p, day), acct_year: acctYear, acct_term: acctTerm, period_id: p, org_id: 'MF',
        plan_type: 'Results', trade_pattern_code: pattern, trade_pattern_name: TRADE[pattern], currency_code: 'JPY', load_id: `LOAD-PROD-${p}` };
      if (pattern === 'prd01') {                                       // materials issued for this week's output
        const use = {};
        for (const prod of PRODS) for (const [m, q] of Object.entries(BOM[prod])) use[m] = (use[m] || 0) + (goodParts[prod][w] * q) / plan[p][prod].y;
        for (const m of Object.keys(MAT)) {
          const qty = Math.round(use[m] || 0); if (!qty) continue;
          const price = MAT[m].std_unit_price_jpy;
          fact_production.push({ ...base, row_no: ++row, goods_code: m, product_id: null, material_id: m, warehouse_code: 'WH-RM',
            inventory_account_code: INV_ACCOUNT.RM, unit: MAT[m].unit, qty_in: 0, qty_out: qty, unit_price_jpy: price, in_amount_jpy: 0, out_amount_jpy: qty * price });
        }
      } else {                                                         // finished products received
        for (const prod of PRODS) {
          const qty = goodParts[prod][w]; if (!qty) continue;
          fact_production.push({ ...base, row_no: ++row, goods_code: prod, product_id: prod, material_id: null, warehouse_code: 'WH-FG',
            inventory_account_code: INV_ACCOUNT.FG, unit: 'pcs', qty_in: qty, qty_out: 0, unit_price_jpy: STD_COST[prod], in_amount_jpy: qty * STD_COST[prod], out_amount_jpy: 0 });
        }
      }
    }
  }
}

/* ---------- 3. fact_purchase (MF) — shape of the Purchase API ----------
 * One row per voucher line (VoucherNo PUR…, RowNo), linked to its purchase order (BasisVoucherNo PO…).
 * Like the API there is no standard price: the price variance (account 5030) is
 *   purchase_amount_jpy − quantity × dim_material.std_unit_price_jpy, calculated in the model.
 * Foreign-currency purchases keep both amounts, like the API's _Fc / _Sc fields:
 *   amount_fc in currency_code, purchase_amount_jpy in company currency, exchange_rate between them.
 */
const SOURCING = { M01: [['S01', 0.7], ['S02', 0.3]], M02: [['S03', 1]], M03: [['S04', 1]], M04: [['S03', 1]] };
const LOT = { kg: 10, pcs: 100 };
const SUP_CURRENCY = { S01: 'USD' };                                        // imported steel is bought in USD; others in JPY
const usdRate = (p) => round6((p >= 202704 ? 158 : 148) * (1 + rand(-0.01, 0.01)));   // weaker JPY from Apr 2027 (IS-002)
const PUR_TRADE = { import: ['AP002', 'TRADE CREDITOR - IMPORT'], local: ['AP001', 'TRADE CREDITOR'] };
const pv = Object.fromEntries(ACT.filter((r) => r.account_id === '5030' && r.org_id === 'MF').map((r) => [r.period_id, yen(r.amount)]));
const SUP = Object.fromEntries(dim_supplier.map((s) => [s.supplier_id, s]));
const fact_purchase = [];
for (const p of PERIODS) {
  const [acctYear, acctTerm] = acct(p);
  const need = {};
  fact_production.filter((r) => r.period_id === p && r.material_id).forEach((r) => { need[r.material_id] = (need[r.material_id] || 0) + r.qty_out; });
  const lines = [];
  const dayOf = {};                                                     // one delivery day per supplier and half-month
  for (const m of Object.keys(MAT)) {
    for (const [sup, share] of SOURCING[m]) {
      for (let rcv = 0; rcv < 2; rcv++) {
        const lot = LOT[MAT[m].unit];
        const qty = Math.max(lot, Math.round((need[m] * share * 0.5 * rand(0.95, 1.05)) / lot) * lot);
        const day = (dayOf[`${sup}|${rcv}`] ??= rcv === 0 ? randInt(3, 12) : randInt(16, 26));
        lines.push({ m, sup, qty, day, rcv, spot: false });
      }
    }
  }
  let V = pv[p] || 0;
  const spotYen = [];
  if (p === 202705) {                                                    // IS-002 / CS-05: three spot lots at a premium in May 2027
    const each = [700000, 660000, 640000];
    each.forEach((v, i) => { lines.push({ m: 'M01', sup: 'S05', qty: 6000, day: 8 + i * 5, rcv: 10 + i, spot: true }); spotYen.push(v); });
    V -= each.reduce((a, b) => a + b, 0);
  }
  const imported = p >= 202704;                                          // IS-002 / CS-04: imported steel ~9 % over standard from Apr 2027
  const normal = lines.filter((l) => !l.spot);
  const w = normal.map((l) => l.qty * MAT[l.m].std_unit_price_jpy * (imported && l.m === 'M01' && l.sup === 'S01' ? 8 : 1));
  const parts = splitInt(V, w);
  spotYen.forEach((v, i) => { lines.filter((l) => l.spot)[i].variance = v; });
  normal.forEach((l, i) => { l.variance = parts[i]; });
  // One voucher per supplier delivery; its lines are the materials delivered together.
  const vouchers = group(lines, (l) => `${l.sup}|${l.rcv}`);
  const order = Object.keys(vouchers).sort((a, b) => vouchers[a][0].day - vouchers[b][0].day || a.localeCompare(b));
  let seq = 0;
  for (const key of order) {
    const vLines = vouchers[key];
    const sup = vLines[0].sup, slipDate = ymd(p, Math.min(vLines[0].day, lastDay(p)));
    const n = ++seq, yymm = String(p).slice(2);
    const currency = SUP_CURRENCY[sup] || 'JPY', rate = currency === 'JPY' ? 1 : usdRate(p);
    const trade = SUP[sup].is_import ? PUR_TRADE.import : PUR_TRADE.local;
    const vat = SUP[sup].is_import ? 0 : 0.07;                          // domestic purchases VAT 7 %; imports 0 % on the invoice
    vLines.forEach((l, i) => {
      const amt = l.qty * MAT[l.m].std_unit_price_jpy + l.variance;      // company-currency amount (ties to 5030 via the standard price)
      const amountFc = currency === 'JPY' ? amt : Math.round((amt / rate) * 100) / 100;
      const tax = Math.round(amt * vat);
      fact_purchase.push({
        voucher_no: `PUR${yymm}${pad(n, 4)}`, row_no: i + 1, slip_date: slipDate, acct_year: acctYear, acct_term: acctTerm, period_id: p,
        org_id: 'MF', trade_pattern_code: trade[0], trade_pattern_name: trade[1], approve_status: 'Approved',
        po_voucher_no: `PO${yymm}${pad(n, 4)}`, supplier_id: sup, goods_code: l.m, material_id: l.m, goods_type_name: 'Raw Mat',
        purchase_account_code: 'C0001', inventory_account_code: 'CA017-1', warehouse_code: '100', unit: MAT[l.m].unit,
        quantity: l.qty, unit_price_fc: round6(amountFc / l.qty), currency_code: currency, exchange_rate: rate, amount_fc: amountFc,
        purchase_amount_jpy: amt, tax_rate: vat, tax_amount_jpy: tax, total_amount_jpy: amt + tax,
        due_date: addDays(slipDate, 30), load_id: `LOAD-PUR-${p}`
      });
    });
  }
}

/* ---------- 4. fact_expense_journal (SG&A) ---------- */
const CATS = {
  '6010': [['Salaries', 0.72, 'Payroll'], ['Social insurance', 0.16, 'Social Security Office'], ['Bonus accrual', 0.12, 'Payroll']],
  '6020': [['Exhibitions', 0.4, 'Event organiser A'], ['Advertising', 0.35, 'Agency B'], ['Samples', 0.25, 'Internal']],
  '6030': [['Standard freight', 0.55, 'Logistics partner A'], ['Express freight', 0.15, 'Courier B'], ['Fuel surcharge', 0.08, 'Logistics partner A'], ['Warehousing', 0.22, 'Warehouse C']],
  '6040': [['Office rent', 0.65, 'Landlord A'], ['Utilities', 0.2, 'Electricity authority'], ['Building maintenance', 0.15, 'Facility service B']],
  '6050': [['Travel', 0.3, 'Travel agency A'], ['Communication', 0.2, 'Telecom B'], ['Office supplies', 0.15, 'Supplier F'], ['Professional fees', 0.35, 'Advisory firm C']]
};
function catWeights(acct, org, p) {
  return CATS[acct].map(([cat, w]) => {
    if (acct === '6030' && org === 'SL' && p >= 202704 && cat === 'Express freight') return w * 2.6;   // IS-004: express shipments
    if (acct === '6030' && org === 'SL' && p >= 202705 && cat === 'Fuel surcharge') return w * 1.5;    // IS-004: fuel surcharge from May
    if (acct === '6040' && org === 'AD' && p >= 202704 && cat === 'Utilities') return w * 0.8;          // IS-005: LED replacement
    return w * rand(0.9, 1.1);
  });
}
const fact_expense_journal = [];
const jvSeq = {};
ACT.filter((r) => /^60/.test(r.account_id)).sort((a, b) => a.period_id - b.period_id || a.org_id.localeCompare(b.org_id) || a.account_id.localeCompare(b.account_id))
  .forEach((r) => {
    const p = r.period_id; jvSeq[p] = (jvSeq[p] || 0) + 1;
    const parts = splitInt(yen(r.amount), catWeights(r.account_id, r.org_id, p));
    CATS[r.account_id].forEach(([cat, , vendor], i) => {
      if (parts[i] === 0) return;
      fact_expense_journal.push({
        journal_no: `JV-${p}-${pad(jvSeq[p], 4)}`, line_no: i + 1, posting_date: ymd(p, lastDay(p)), period_id: p, org_id: r.org_id,
        account_id: r.account_id, expense_category: cat, vendor_name: vendor, description: `${cat} ${String(p).slice(0, 4)}-${String(p).slice(4)}`,
        amount_jpy: parts[i], load_id: `LOAD-JNL-${p}`
      });
    });
  });

/* ---------- 5. src_pl_report — shape of the Profit/Loss API ----------
 * The API returns a P&L report, one call per month and department: heading rows (Indent 0, no AcCode, zeros)
 * and account rows (Indent 1) with TotalBL (year to date before the month), Amount (the month) and
 * Total (= TotalBL + Amount). Sales are positive and costs negative. The rows carry no period or department,
 * so the pipeline adds acct_year / acct_term / org_id from the request. fact_financial (ACT) is built from it.
 */
const DIM_ACCOUNT = read('dim_account');
const PL_SECTIONS = [['REVENUE', 'NET SALES'], ['COGS', 'COST OF SALES'], ['SGA', 'SELLING AND ADMINISTRATIVE EXPENSES']];
const plMonth = {};
ACT.forEach((r) => { const k = `${r.period_id}|${r.org_id}|${r.account_id}`; plMonth[k] = (plMonth[k] || 0) + yen(r.amount); });
const src_pl_report = [];
for (const org of [...new Set(ACT.map((r) => r.org_id))].sort()) {
  for (const p of PERIODS) {
    const [acctYear, acctTerm] = acct(p);
    const fyMonths = PERIODS.filter((q) => acct(q)[0] === acctYear);
    const orgAccounts = new Set(ACT.filter((r) => r.org_id === org && fyMonths.includes(r.period_id)).map((r) => r.account_id));
    let seq = 0;
    const base = { acct_year: acctYear, acct_term: acctTerm, period_id: p, org_id: org, load_id: `LOAD-PL-${p}` };
    for (const [cls, heading] of PL_SECTIONS) {
      const accts = DIM_ACCOUNT.filter((a) => a.account_class === cls && orgAccounts.has(a.account_id));
      if (!accts.length) continue;
      src_pl_report.push({ ...base, row_seq: ++seq, indent: 0, dc_type: 0, account_code: null, sub_code: null, account_name: heading, balance_before: 0, amount: 0, total: 0 });
      for (const a of accts) {
        const sign = cls === 'REVENUE' ? 1 : -1;
        const before = fyMonths.filter((q) => q < p).reduce((t, q) => t + (plMonth[`${q}|${org}|${a.account_id}`] || 0), 0) * sign;
        const amount = (plMonth[`${p}|${org}|${a.account_id}`] || 0) * sign;
        src_pl_report.push({ ...base, row_seq: ++seq, indent: 1, dc_type: 0, account_code: a.account_id, sub_code: null,
          account_name: `    ${a.account_name.toUpperCase()}`, balance_before: before, amount, total: before + amount });
      }
    }
  }
}

/* ---------- reconciliation (fails the build on any mismatch) ---------- */
const errors = [];
const sumBy = (rows, keyFn, valFn) => rows.reduce((m, r) => { const k = keyFn(r); m[k] = (m[k] || 0) + valFn(r); return m; }, {});
function same(label, a, b) {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if ((a[k] || 0) !== (b[k] || 0)) errors.push(`${label} ${k}: detail ${a[k] || 0} vs P&L ${b[k] || 0}`);
}
const k4 = (r, acct) => `${r.period_id}|${r.org_id}|${r.customer_id}|${r.product_id}|${acct}`;
same('Sales revenue', sumBy(fact_sales, (r) => k4(r, r.revenue_account_id), (r) => r.sales_amount_jpy),
  sumBy(ACT.filter((r) => /^40/.test(r.account_id)), (r) => k4(r, r.account_id), (r) => yen(r.amount)));
same('Sales cost of goods', sumBy(fact_sales, (r) => k4(r, '5010'), (r) => r.cost_amount_jpy),
  sumBy(ACT.filter((r) => r.account_id === '5010'), (r) => k4(r, '5010'), (r) => yen(r.amount)));
same('Purchase price variance', sumBy(fact_purchase, (r) => r.period_id, (r) => r.purchase_amount_jpy - r.quantity * MAT[r.material_id].std_unit_price_jpy), pv);
same('P&L report (Amount, sign by account class)',
  sumBy(src_pl_report.filter((r) => r.account_code), (r) => `${r.period_id}|${r.org_id}|${r.account_code}`,
    (r) => r.amount * (DIM_ACCOUNT.find((a) => a.account_id === r.account_code).account_class === 'REVENUE' ? 1 : -1)),
  plMonth);
for (const r of src_pl_report) if (r.total !== r.balance_before + r.amount) errors.push(`P&L report total ${r.period_id} ${r.org_id} ${r.account_code}`);
same('Expense journal', sumBy(fact_expense_journal, (r) => `${r.period_id}|${r.org_id}|${r.account_id}`, (r) => r.amount_jpy),
  sumBy(ACT.filter((r) => /^60/.test(r.account_id)), (r) => `${r.period_id}|${r.org_id}|${r.account_id}`, (r) => yen(r.amount)));
// Production: finished goods received must cover what was sold (stock never negative), and amounts = qty × standard price.
const fgStock = {};
for (const p of PERIODS) {
  for (const prod of PRODS) {
    const received = fact_production.filter((r) => r.period_id === p && r.product_id === prod).reduce((a, r) => a + r.qty_in, 0);
    if (received !== plan[p][prod].good) errors.push(`Production received ${p} ${prod}: ${received} vs ${plan[p][prod].good}`);
    fgStock[prod] = (fgStock[prod] ?? Math.round((shippedBy[`${PERIODS[0]}|${prod}`] || 0) * 0.5)) + received - (shippedBy[`${p}|${prod}`] || 0);
    if (fgStock[prod] < 0) errors.push(`Negative finished-goods stock ${p} ${prod}`);
  }
}
for (const r of fact_production) {
  if (r.in_amount_jpy !== r.qty_in * r.unit_price_jpy || r.out_amount_jpy !== r.qty_out * r.unit_price_jpy) errors.push(`Production amount ${r.voucher_no}/${r.row_no}`);
  if ((r.qty_in > 0) === (r.qty_out > 0)) errors.push(`Production line must be in or out ${r.voucher_no}/${r.row_no}`);
}
for (const r of fact_purchase) {
  if (r.purchase_amount_jpy <= 0 || r.total_amount_jpy !== r.purchase_amount_jpy + r.tax_amount_jpy) errors.push(`Purchase line ${r.voucher_no}/${r.row_no}`);
  if (Math.abs(r.amount_fc * r.exchange_rate - r.purchase_amount_jpy) > Math.max(1, r.exchange_rate)) errors.push(`Purchase FX ${r.voucher_no}/${r.row_no}`);
}

/* ---------- table spec: one source for CSV columns and notebook schemas ---------- */
const S = 'STRING', I = 'INT', B = 'BIGINT', BOOL = 'BOOLEAN', D = 'DATE', TS = 'TIMESTAMP';
const M2 = 'DECIMAL(18,2)', M4 = 'DECIMAL(18,4)', J = 'DECIMAL(18,0)', Q3 = 'DECIMAL(18,3)', P6 = 'DECIMAL(18,6)', R4 = 'DECIMAL(9,4)', R9 = 'DECIMAL(18,9)';
const TABLES = [
  // existing gold tables (docs/data-model.md §3)
  ['dim_organization', 'Organizations (company → division → department)', read('dim_organization'), { org_id: S, org_code: S, org_name: S, parent_org_id: S, org_level: I, org_path: S, is_leaf: BOOL, sort_order: I }],
  ['dim_organization_text', 'Organization names per language', read('dim_organization_text'), { org_id: S, language_code: S, org_name: S }],
  ['dim_fiscal_period', 'Months, April–March fiscal year', read('dim_fiscal_period'), { period_id: I, fiscal_year: I, fiscal_month_no: I, fiscal_quarter: I, calendar_year: I, calendar_month: I, start_date: D, end_date: D, is_closed: BOOL }],
  ['dim_metric', 'The four company Metrics', read('dim_metric'), { metric_id: S, metric_name: S, favorable_direction: I, sort_order: I }],
  ['dim_account', 'P&L accounts', read('dim_account'), { account_id: S, account_name: S, account_class: S, sort_order: I }],
  ['account_metric_map', 'Signs that build Metrics from accounts', read('account_metric_map'), { account_id: S, metric_id: S, sign: I }],
  ['dim_customer', 'Customers', read('dim_customer'), { customer_id: S, customer_name: S, region: S, country: S, owner_org_id: S }],
  ['dim_product', 'Products', read('dim_product'), { product_id: S, product_name: S, product_category: S }],
  ['dim_scenario', 'Actual and budget', read('dim_scenario'), { scenario_id: S, scenario_name: S }],
  ['org_metric_applicability', 'Which Metrics apply to each organization', read('org_metric_applicability'), { org_id: S, metric_id: S, is_applicable: BOOL }],
  ['fact_financial', 'P&L actual (from the Profit/Loss API) and budget, JPY millions', FF, { period_id: I, org_id: S, account_id: S, customer_id: S, product_id: S, scenario_id: S, amount: M2, load_id: S }],
  ['fact_baseline_forecast', 'ML forecast without Actions, JPY millions', read('fact_baseline_forecast'), { forecast_run_id: S, as_of_period_id: I, period_id: I, org_id: S, account_id: S, amount: M2 }],
  ['ml_model_run', 'Forecast model runs', read('ml_model_run'), { forecast_run_id: S, as_of_period_id: I, notebook: S, model_name: S, model_version: S, grain: S, training_from: I, training_to: I, training_months: I, features: S, target_adjustment: S, backtest_method: S, backtest_mape_rev: M2, backtest_mape_gp: M2, backtest_mape_sga: M2, backtest_mape_op: M2, interval_level: I, status: S, run_at: TS }],
  ['ml_driver_sensitivity', 'Driver sensitivities from the model', read('ml_driver_sensitivity'), { forecast_run_id: S, org_id: S, driver_id: S, metric_id: S, impact_per_unit_month: M4, importance_rank: I, significance: S, typical_fy_op_impact: M2 }],
  ['ml_forecast_range', '80 % forecast range', read('ml_forecast_range'), { forecast_run_id: S, org_id: S, metric_id: S, baseline_fy: M2, low: M2, high: M2 }],
  ['dim_forecast_driver', 'Forecast drivers', read('dim_forecast_driver'), { driver_id: S, unit: S, value_type: S, budget_value: M4, typical_change: M4, decimals: I }],
  // new: accounting source detail
  ['dim_material', 'Purchased materials (new)', dim_material, { material_id: S, material_name: S, material_group: S, unit: S, std_unit_price_jpy: M2 }],
  ['dim_supplier', 'Suppliers (new)', dim_supplier, { supplier_id: S, supplier_name: S, country: S, is_import: BOOL, supplier_type: S }],
  ['fact_sales', 'Sales API: voucher lines (SAL…), whole JPY (new)', fact_sales, { voucher_no: S, row_no: I, slip_date: D, acct_year: I, acct_term: I, period_id: I, org_id: S, trade_pattern_code: S, trade_pattern_name: S, approve_status: S, customer_id: S, goods_code: S, product_id: S, goods_type_name: S, revenue_account_id: S, warehouse_code: S, unit: S, quantity: Q3, unit_price_jpy: P6, sales_amount_jpy: J, tax_rate: R4, tax_amount_jpy: J, total_amount_jpy: J, cost_price_jpy: P6, cost_amount_jpy: J, currency_code: S, exchange_rate: R9, due_date: D, load_id: S }],
  ['fact_purchase', 'Purchase API: voucher lines (PUR…), no standard price, whole JPY plus foreign-currency amount (new)', fact_purchase, { voucher_no: S, row_no: I, slip_date: D, acct_year: I, acct_term: I, period_id: I, org_id: S, trade_pattern_code: S, trade_pattern_name: S, approve_status: S, po_voucher_no: S, supplier_id: S, goods_code: S, material_id: S, goods_type_name: S, purchase_account_code: S, inventory_account_code: S, warehouse_code: S, unit: S, quantity: Q3, unit_price_fc: P6, currency_code: S, exchange_rate: R9, amount_fc: M2, purchase_amount_jpy: J, tax_rate: R4, tax_amount_jpy: J, total_amount_jpy: J, due_date: D, load_id: S }],
  ['fact_production', 'Production API: voucher lines, RM to WIP (materials out) and WIP to FG (products in), standard cost, whole JPY (new)', fact_production, { voucher_no: S, row_no: I, slip_date: D, acct_year: I, acct_term: I, period_id: I, org_id: S, plan_type: S, trade_pattern_code: S, trade_pattern_name: S, goods_code: S, product_id: S, material_id: S, warehouse_code: S, inventory_account_code: S, unit: S, qty_in: Q3, qty_out: Q3, unit_price_jpy: M2, in_amount_jpy: J, out_amount_jpy: J, currency_code: S, load_id: S }],
  ['fact_expense_journal', 'Expenses API: SG&A journal lines, whole JPY (new)', fact_expense_journal, { journal_no: S, line_no: I, posting_date: D, period_id: I, org_id: S, account_id: S, expense_category: S, vendor_name: S, description: S, amount_jpy: J, load_id: S }],
  ['src_pl_report', 'Profit/Loss API: P&L report rows per month and department, JPY, sales + / costs - (new; feeds fact_financial ACT)', src_pl_report, { acct_year: I, acct_term: I, period_id: I, org_id: S, row_seq: I, indent: I, dc_type: I, account_code: S, sub_code: S, account_name: S, balance_before: M2, amount: M2, total: M2, load_id: S }]
];
for (const [name, , rows, cols] of TABLES) {
  const dataCols = new Set(rows.flatMap((r) => Object.keys(r)));
  for (const c of dataCols) if (!(c in cols)) errors.push(`${name}: column ${c} missing from spec`);
  for (const c of Object.keys(cols)) if (!dataCols.has(c)) errors.push(`${name}: spec column ${c} not in data`);
}
if (errors.length) { console.error(`FAILED — ${errors.length} problem(s):\n` + errors.slice(0, 30).join('\n')); process.exit(1); }

/* ---------- write CSVs ---------- */
function cell(v, type) {
  if (v === null || v === undefined) return '';
  if (type.startsWith('DECIMAL')) { const scale = Number(type.match(/,(\d+)/)[1]); return Number(v).toFixed(scale); }
  if (typeof v === 'object') v = JSON.stringify(v);
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
fs.rmSync(OUT_DATA, { recursive: true, force: true });
fs.mkdirSync(OUT_DATA, { recursive: true });
for (const [name, , rows, cols] of TABLES) {
  const names = Object.keys(cols);
  const lines = [names.join(','), ...rows.map((r) => names.map((c) => cell(r[c], cols[c])).join(','))];
  fs.writeFileSync(path.join(OUT_DATA, `${name}.csv`), lines.join('\n') + '\n', 'utf8');
}

/* ---------- write the notebook ---------- */
const md = (s) => ({ cell_type: 'markdown', metadata: {}, source: s.trim().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : '')) });
const code = (s) => ({ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: s.trim().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : '')) });
const specPy = TABLES.map(([name, desc, rows, cols]) =>
  `    "${name}": ("${Object.entries(cols).map(([c, t]) => `${c} ${t}`).join(', ')}", ${rows.length}),  # ${desc}`).join('\n');
const nb = {
  nbformat: 4, nbformat_minor: 5,
  metadata: { kernelspec: { name: 'synapse_pyspark', display_name: 'PySpark (Synapse)', language: 'Python' }, language_info: { name: 'python' } },
  cells: [
    md(`# 01 · Load mock data into the Lakehouse

Creates the AIMS gold tables in the **default Lakehouse** of this notebook from the CSV files in \`Files/mock-data\`.
Generated by \`fabric/tools/generate-fabric-mock-data.mjs\` — **do not edit by hand**; change the generator and re-import.

**Before you run:** attach the Lakehouse (left panel → Lakehouses → Add) and upload the \`mock-data\` folder to its **Files** area.
Running it again replaces every table (overwrite), so it is safe to repeat.

SIMULATED DATA. \`fact_financial\` is in JPY millions; the detail tables are in whole JPY. \`fact_sales\`,
\`fact_purchase\` and \`fact_expense_journal\` add up exactly to \`fact_financial\` actuals. \`fact_production\` holds
production vouchers (materials issued, products received) at standard cost; it has no P&L account of its own.`),
    code(`SOURCE = "Files/mock-data"

# table name: (Spark schema, expected row count)
TABLES = {
${specPy}
}
print(f"{len(TABLES)} tables to load")`),
    code(`results = []
for name, (schema, expected) in TABLES.items():
    df = (spark.read
          .option("header", True)
          .option("escape", '"')
          .option("encoding", "UTF-8")
          .option("mode", "FAILFAST")
          .schema(schema)
          .csv(f"{SOURCE}/{name}.csv"))
    df.write.mode("overwrite").option("overwriteSchema", "true").format("delta").saveAsTable(name)
    loaded = spark.table(name).count()
    results.append((name, expected, loaded, "OK" if loaded == expected else "ROW COUNT MISMATCH"))

display(spark.createDataFrame(results, "table STRING, expected INT, loaded BIGINT, status STRING"))
assert all(r[3] == "OK" for r in results), "Some tables did not load the expected number of rows"`),
    md(`## Check: detail tables add up to the P&L

Each row compares a detail table with \`fact_financial\` actuals (converted to whole JPY). \`difference\` must be 0 everywhere.`),
    code(`checks = spark.sql("""
WITH pl AS (
  SELECT account_id, CAST(ROUND(SUM(amount) * 1000000) AS DECIMAL(18,0)) AS pl_jpy
  FROM fact_financial WHERE scenario_id = 'ACT' GROUP BY account_id
), detail AS (
  SELECT revenue_account_id AS account_id, SUM(sales_amount_jpy) AS detail_jpy, 'fact_sales (revenue)' AS source FROM fact_sales GROUP BY revenue_account_id
  UNION ALL SELECT '5010', SUM(cost_amount_jpy), 'fact_sales (cost of goods sold)' FROM fact_sales
  UNION ALL SELECT '5030', SUM(p.purchase_amount_jpy - p.quantity * m.std_unit_price_jpy), 'fact_purchase (amount - qty x standard price)' FROM fact_purchase p JOIN dim_material m ON p.material_id = m.material_id
  UNION ALL SELECT account_id, SUM(amount_jpy), 'fact_expense_journal' FROM fact_expense_journal GROUP BY account_id
  UNION ALL SELECT r.account_code, CAST(SUM(CASE WHEN a.account_class = 'REVENUE' THEN r.amount ELSE -r.amount END) AS DECIMAL(18,0)), 'src_pl_report (P&L API)'
    FROM src_pl_report r JOIN dim_account a ON r.account_code = a.account_id GROUP BY r.account_code
)
SELECT d.source, d.account_id, p.pl_jpy, d.detail_jpy, d.detail_jpy - p.pl_jpy AS difference
FROM detail d JOIN pl p USING (account_id)
ORDER BY d.account_id
""")
display(checks)
assert checks.filter("difference <> 0").count() == 0, "A detail table does not add up to fact_financial"
print("All detail tables reconcile with fact_financial.")`)
  ]
};
fs.mkdirSync(OUT_NB, { recursive: true });
fs.writeFileSync(path.join(OUT_NB, '01_load_mock_data.ipynb'), JSON.stringify(nb, null, 1) + '\n', 'utf8');

console.log('Reconciliation: all detail tables match fact_financial actuals.');
for (const [name, , rows] of TABLES) console.log(`  ${name.padEnd(26)} ${String(rows.length).padStart(6)} rows`);
