#!/usr/bin/env node
/*
 * Builds the Fabric Lakehouse mock data set.
 *
 *  1. Reads the mockup's gold tables (mockup/data/*.json).
 *  2. Generates the accounting source detail that the API will deliver:
 *       fact_sales            ← Sales API      (invoice lines: quantity, price, amount, standard cost)
 *       fact_purchase         ← Purchase API   (receipts: quantity, actual vs standard price)
 *       fact_production       ← Production API (monthly output, yield, inventory, labour hours)
 *       fact_expense_journal  ← Expenses API   (SG&A journal lines)
 *     The Profit/Loss API feeds the existing fact_financial (scenario ACT).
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

/* ---------- 1. fact_sales ---------- */
const PRICE = { P01: 1000, P02: 1500, P03: 8000, P04: 6000, P05: 10000 };   // JPY per unit (P05 per service hour)
const UNIT = { P01: 'pcs', P02: 'pcs', P03: 'pcs', P04: 'pcs', P05: 'hour' };
const CUST_FACTOR = { C01: 1.0, C02: 0.98, C03: 1.02, C04: 0.95, C05: 0.94, C06: 0.96, C07: 0.95, C08: 0.97 };
const revKey = (r) => `${r.period_id}|${r.org_id}|${r.customer_id}|${r.product_id}`;
const revRows = group(ACT.filter((r) => r.account_id === '4010' || r.account_id === '4020'), revKey);
const costRows = group(ACT.filter((r) => r.account_id === '5010'), revKey);
const keys = [...new Set([...Object.keys(revRows), ...Object.keys(costRows)])].sort();

const fact_sales = [];
const invSeq = {};
const byCustMonth = group(keys, (k) => k.split('|').slice(0, 3).join('|'));   // period|org|customer
for (const cm of Object.keys(byCustMonth).sort()) {
  const [period, org, cust] = cm.split('|'); const p = Number(period);
  const nInv = randInt(2, 3);
  const days = Array.from({ length: nInv }, (_, i) => Math.min(lastDay(p), Math.round(((i + 0.5) * lastDay(p)) / nInv) + randInt(-2, 2)));
  const invNos = days.map(() => { invSeq[p] = (invSeq[p] || 0) + 1; return `INV-${p}-${pad(invSeq[p], 4)}`; });
  const lineNo = invNos.map(() => 0);
  for (const k of byCustMonth[cm]) {
    const prod = k.split('|')[3];
    const rev = (revRows[k] || []).reduce((a, r) => a + yen(r.amount), 0);
    const cost = (costRows[k] || []).reduce((a, r) => a + yen(r.amount), 0);
    const account = (revRows[k] || [{ account_id: prod === 'P05' ? '4020' : '4010' }])[0].account_id;
    const w = invNos.map(() => rand(0.6, 1.4));
    const revParts = splitInt(rev, w), costParts = splitInt(cost, w);
    let price = PRICE[prod] * CUST_FACTOR[cust] * (1 + rand(-0.015, 0.015));
    if (cust === 'C03' && prod === 'P04' && p >= 202706) price *= 1.06;              // IS-008: higher-spec model, +6 % price
    invNos.forEach((inv, i) => {
      if (revParts[i] === 0 && costParts[i] === 0) return;
      const qty = revParts[i] === 0 ? 0 : Math.max(1, Math.round(revParts[i] / price)) * Math.sign(revParts[i]);
      fact_sales.push({
        invoice_no: inv, line_no: ++lineNo[i], invoice_date: ymd(p, days[i]), period_id: p, org_id: org,
        customer_id: cust, product_id: prod, revenue_account_id: account, quantity: qty, unit: UNIT[prod],
        unit_price_jpy: qty ? round2(revParts[i] / qty) : null, sales_amount_jpy: revParts[i], std_cost_jpy: costParts[i],
        load_id: `LOAD-SALES-${p}`
      });
    });
  }
}

/* ---------- 2. fact_production (MF) ---------- */
const LINE = { P01: 'L1', P02: 'L1', P03: 'L2', P04: 'L2' };
const STD_HOURS = { P01: 0.02, P02: 0.03, P03: 0.25, P04: 0.30 };   // standard labour hours per good unit
const LABOUR_RATE = 3000;                                              // JPY per standard hour
const eff = Object.fromEntries(ACT.filter((r) => r.account_id === '5040' && r.org_id === 'MF').map((r) => [r.period_id, yen(r.amount)]));
const shippedBy = {};
fact_sales.filter((r) => r.product_id !== 'P05').forEach((r) => { const k = `${r.period_id}|${r.product_id}`; shippedBy[k] = (shippedBy[k] || 0) + r.quantity; });
const fact_production = [];
const opening = {};
for (const p of PERIODS) {
  const prods = ['P01', 'P02', 'P03', 'P04'];
  const rows = prods.map((prod) => {
    const shipped = shippedBy[`${p}|${prod}`] || 0;
    const open = opening[prod] ?? Math.round(shipped * 0.5);
    let close = Math.round(shipped * rand(0.42, 0.58));
    let good = shipped + close - open;
    if (good < 0) { good = 0; close = open - shipped; }
    const baseYield = LINE[prod] === 'L1' ? (p >= 202705 ? 0.955 : 0.92) : 0.96;  // IS-007: Line 1 yield 92.0 → 95.5 %
    const y = baseYield + rand(-0.003, 0.003);
    const produced = good === 0 ? 0 : Math.round(good / y);
    opening[prod] = close;
    return { prod, shipped, open, close, good, produced, stdH: round2(good * STD_HOURS[prod]) };
  });
  const favorableL1 = p >= 202705;
  const w = rows.map((r) => r.stdH * (favorableL1 && LINE[r.prod] === 'L1' ? 6 : 1));
  const parts = splitInt(eff[p] || 0, w);
  rows.forEach((r, i) => fact_production.push({
    period_id: p, org_id: 'MF', line_id: LINE[r.prod], product_id: r.prod,
    opening_stock_qty: r.open, produced_qty: r.produced, good_qty: r.good, scrap_qty: r.produced - r.good,
    yield_pct: r.produced ? round2((r.good / r.produced) * 100) : null, shipped_qty: r.shipped, closing_stock_qty: r.close,
    std_labour_hours: r.stdH, actual_labour_hours: round2(r.stdH + parts[i] / LABOUR_RATE),
    efficiency_variance_jpy: parts[i], load_id: `LOAD-PROD-${p}`
  }));
}

/* ---------- 3. fact_purchase (MF) ---------- */
const BOM = { P01: { M01: 0.8 }, P02: { M02: 0.3, M04: 0.2 }, P03: { M01: 2.5, M03: 4 }, P04: { M02: 1.0, M03: 12 } };
const SOURCING = { M01: [['S01', 0.7], ['S02', 0.3]], M02: [['S03', 1]], M03: [['S04', 1]], M04: [['S03', 1]] };
const LOT = { kg: 10, pcs: 100 };
const pv = Object.fromEntries(ACT.filter((r) => r.account_id === '5030' && r.org_id === 'MF').map((r) => [r.period_id, yen(r.amount)]));
const fact_purchase = [];
let poSeq = 0;
for (const p of PERIODS) {
  const need = {};
  fact_production.filter((r) => r.period_id === p).forEach((r) => {
    for (const [m, q] of Object.entries(BOM[r.product_id])) need[m] = (need[m] || 0) + r.produced_qty * q;
  });
  const lines = [];
  for (const m of Object.keys(MAT)) {
    for (const [sup, share] of SOURCING[m]) {
      for (let rcv = 0; rcv < 2; rcv++) {
        const lot = LOT[MAT[m].unit];
        const qty = Math.max(lot, Math.round((need[m] * share * 0.5 * rand(0.95, 1.05)) / lot) * lot);
        lines.push({ m, sup, qty, day: rcv === 0 ? randInt(3, 12) : randInt(16, 26), spot: false });
      }
    }
  }
  let V = pv[p] || 0;
  const spotYen = [];
  if (p === 202705) {                                                    // IS-002 / CS-05: three spot lots at a premium in May 2027
    const each = [700000, 660000, 640000];
    each.forEach((v, i) => { lines.push({ m: 'M01', sup: 'S05', qty: 6000, day: 8 + i * 5, spot: true }); spotYen.push(v); });
    V -= each.reduce((a, b) => a + b, 0);
  }
  const imported = p >= 202704;                                          // IS-002 / CS-04: imported steel ~9 % over standard from Apr 2027
  const normal = lines.filter((l) => !l.spot);
  const w = normal.map((l) => l.qty * MAT[l.m].std_unit_price_jpy * (imported && l.m === 'M01' && l.sup === 'S01' ? 8 : 1));
  const parts = splitInt(V, w);
  let si = 0, ni = 0;
  lines.sort((a, b) => a.day - b.day).forEach((l) => {
    const variance = l.spot ? spotYen[si++] : parts[normal.indexOf(l)];
    ni++;
    const std = MAT[l.m].std_unit_price_jpy, stdAmt = l.qty * std, amt = stdAmt + variance;
    fact_purchase.push({
      po_no: `PO-${p}-${pad(++poSeq, 4)}`, line_no: 1, receipt_date: ymd(p, Math.min(l.day, lastDay(p))), period_id: p, org_id: 'MF',
      supplier_id: l.sup, material_id: l.m, quantity: l.qty, unit: MAT[l.m].unit, unit_price_jpy: round2(amt / l.qty),
      purchase_amount_jpy: amt, std_unit_price_jpy: std, std_amount_jpy: stdAmt, price_variance_jpy: variance,
      is_spot: l.spot, load_id: `LOAD-PUR-${p}`
    });
  });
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

/* ---------- reconciliation (fails the build on any mismatch) ---------- */
const errors = [];
const sumBy = (rows, keyFn, valFn) => rows.reduce((m, r) => { const k = keyFn(r); m[k] = (m[k] || 0) + valFn(r); return m; }, {});
function same(label, a, b) {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if ((a[k] || 0) !== (b[k] || 0)) errors.push(`${label} ${k}: detail ${a[k] || 0} vs P&L ${b[k] || 0}`);
}
const k4 = (r, acct) => `${r.period_id}|${r.org_id}|${r.customer_id}|${r.product_id}|${acct}`;
same('Sales revenue', sumBy(fact_sales, (r) => k4(r, r.revenue_account_id), (r) => r.sales_amount_jpy),
  sumBy(ACT.filter((r) => /^40/.test(r.account_id)), (r) => k4(r, r.account_id), (r) => yen(r.amount)));
same('Sales standard cost', sumBy(fact_sales, (r) => k4(r, '5010'), (r) => r.std_cost_jpy),
  sumBy(ACT.filter((r) => r.account_id === '5010'), (r) => k4(r, '5010'), (r) => yen(r.amount)));
same('Purchase price variance', sumBy(fact_purchase, (r) => r.period_id, (r) => r.price_variance_jpy), pv);
same('Production efficiency variance', sumBy(fact_production, (r) => r.period_id, (r) => r.efficiency_variance_jpy), eff);
same('Expense journal', sumBy(fact_expense_journal, (r) => `${r.period_id}|${r.org_id}|${r.account_id}`, (r) => r.amount_jpy),
  sumBy(ACT.filter((r) => /^60/.test(r.account_id)), (r) => `${r.period_id}|${r.org_id}|${r.account_id}`, (r) => yen(r.amount)));
const prodPrev = {};
for (const r of fact_production) {
  if (r.closing_stock_qty !== r.opening_stock_qty + r.good_qty - r.shipped_qty) errors.push(`Stock roll ${r.period_id} ${r.product_id}`);
  if (r.closing_stock_qty < 0) errors.push(`Negative stock ${r.period_id} ${r.product_id}`);
  if (prodPrev[r.product_id] !== undefined && prodPrev[r.product_id] !== r.opening_stock_qty) errors.push(`Opening ≠ previous closing ${r.period_id} ${r.product_id}`);
  prodPrev[r.product_id] = r.closing_stock_qty;
}
same('Shipped vs sold quantity', sumBy(fact_production, (r) => `${r.period_id}|${r.product_id}`, (r) => r.shipped_qty), shippedBy);
for (const r of fact_purchase) if (r.purchase_amount_jpy !== r.std_amount_jpy + r.price_variance_jpy || r.purchase_amount_jpy <= 0) errors.push(`Purchase line ${r.po_no}`);

/* ---------- table spec: one source for CSV columns and notebook schemas ---------- */
const S = 'STRING', I = 'INT', B = 'BIGINT', BOOL = 'BOOLEAN', D = 'DATE', TS = 'TIMESTAMP';
const M2 = 'DECIMAL(18,2)', M4 = 'DECIMAL(18,4)', J = 'DECIMAL(18,0)';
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
  ['fact_sales', 'Sales API: invoice lines, whole JPY (new)', fact_sales, { invoice_no: S, line_no: I, invoice_date: D, period_id: I, org_id: S, customer_id: S, product_id: S, revenue_account_id: S, quantity: B, unit: S, unit_price_jpy: M2, sales_amount_jpy: J, std_cost_jpy: J, load_id: S }],
  ['fact_purchase', 'Purchase API: goods receipts, whole JPY (new)', fact_purchase, { po_no: S, line_no: I, receipt_date: D, period_id: I, org_id: S, supplier_id: S, material_id: S, quantity: B, unit: S, unit_price_jpy: M2, purchase_amount_jpy: J, std_unit_price_jpy: M2, std_amount_jpy: J, price_variance_jpy: J, is_spot: BOOL, load_id: S }],
  ['fact_production', 'Production API: monthly output and inventory per product (new)', fact_production, { period_id: I, org_id: S, line_id: S, product_id: S, opening_stock_qty: B, produced_qty: B, good_qty: B, scrap_qty: B, yield_pct: M2, shipped_qty: B, closing_stock_qty: B, std_labour_hours: M2, actual_labour_hours: M2, efficiency_variance_jpy: J, load_id: S }],
  ['fact_expense_journal', 'Expenses API: SG&A journal lines, whole JPY (new)', fact_expense_journal, { journal_no: S, line_no: I, posting_date: D, period_id: I, org_id: S, account_id: S, expense_category: S, vendor_name: S, description: S, amount_jpy: J, load_id: S }]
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

SIMULATED DATA. \`fact_financial\` is in JPY millions; the new detail tables (\`fact_sales\`, \`fact_purchase\`,
\`fact_production\`, \`fact_expense_journal\`) are in whole JPY and add up exactly to \`fact_financial\` actuals.`),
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
  UNION ALL SELECT '5010', SUM(std_cost_jpy), 'fact_sales (standard cost)' FROM fact_sales
  UNION ALL SELECT '5030', SUM(price_variance_jpy), 'fact_purchase (price variance)' FROM fact_purchase
  UNION ALL SELECT '5040', SUM(efficiency_variance_jpy), 'fact_production (efficiency variance)' FROM fact_production
  UNION ALL SELECT account_id, SUM(amount_jpy), 'fact_expense_journal' FROM fact_expense_journal GROUP BY account_id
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
