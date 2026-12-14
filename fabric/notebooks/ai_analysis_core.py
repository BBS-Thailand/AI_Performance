# ---- core logic of notebook 04 (pure pandas, no Spark), so it can be tested outside Fabric ----
import json, re, math
import pandas as pd

METRICS = ["REV", "GP", "SGA", "OP"]
FILTER_KEYS = ["org_id", "account_id", "customer_id", "product_id"]
PROMPT_VERSION = "monthly-v2"


def r2(x):
    return round(float(x), 2) if x is not None and not (isinstance(x, float) and math.isnan(x)) else None


# ------------------------------------------------------------------ periods
def periods(dim_period, as_of):
    p = dim_period.set_index("period_id")
    fy, mno = int(p.loc[as_of, "fiscal_year"]), int(p.loc[as_of, "fiscal_month_no"])
    ytd = sorted(dim_period[(dim_period.fiscal_year == fy) & (dim_period.fiscal_month_no <= mno)].period_id.astype(int))
    py = sorted(dim_period[(dim_period.fiscal_year == fy - 1) & (dim_period.fiscal_month_no <= mno)].period_id.astype(int))
    py_month = [int(x) for x in dim_period[(dim_period.fiscal_year == fy - 1) & (dim_period.fiscal_month_no == mno)].period_id]
    return {"as_of": as_of, "fiscal_year": fy, "months": mno, "ytd": ytd, "py": py, "py_month": py_month}


# ------------------------------------------------------------------ facts with metric columns
def metric_facts(fact, amap):
    """fact_financial with one column per Metric (amount × sign), at the fact grain."""
    f = fact.copy()
    for m in METRICS:
        s = amap[amap.metric_id == m].set_index("account_id")["sign"]
        f[m] = f["amount"] * f["account_id"].map(s).fillna(0)
    return f


def variance(f, per, keys):
    """Actual − Budget per Metric for YTD and the month, plus prior-year actual YTD, grouped by keys."""
    ytd = f[f.period_id.isin(per["ytd"])]
    mon = f[f.period_id == per["as_of"]]
    pyf = f[(f.scenario_id == "ACT") & f.period_id.isin(per["py"])]

    def g(df, scen):
        d = df[df.scenario_id == scen]
        return d.groupby(keys)[METRICS].sum() if keys else d[METRICS].sum().to_frame().T

    a, b = g(ytd, "ACT"), g(ytd, "BUD")
    idx = a.index.union(b.index)
    a, b = a.reindex(idx, fill_value=0), b.reindex(idx, fill_value=0)
    ma, mb = g(mon, "ACT").reindex(idx, fill_value=0), g(mon, "BUD").reindex(idx, fill_value=0)
    pa = (pyf.groupby(keys)[METRICS].sum() if keys else pyf[METRICS].sum().to_frame().T).reindex(idx, fill_value=0)
    res = pd.DataFrame(index=idx)
    for m in METRICS:
        res[f"act_{m}"] = a[m]; res[f"bud_{m}"] = b[m]; res[f"var_{m}"] = a[m] - b[m]
        res[f"mvar_{m}"] = ma[m] - mb[m]; res[f"py_{m}"] = pa[m]
    return res


def annual_op(ytd_op, months, one_off):
    return ytd_op if one_off else ytd_op / months * 12


# ------------------------------------------------------------------ data pack sent to the AI
def build_pack(t, per, threshold, max_insights, prior_points=None):
    f = metric_facts(t["fact_financial"], t["account_metric_map"])
    orgs = t["dim_organization"]
    leaf = list(orgs[orgs.is_leaf.astype(str).str.lower() == "true"].org_id)
    names = {
        "org": dict(zip(orgs.org_id, orgs.org_name)),
        "account": dict(zip(t["dim_account"].account_id, t["dim_account"].account_name)),
        "customer": dict(zip(t["dim_customer"].customer_id, t["dim_customer"].customer_name + " (" + t["dim_customer"].country.astype(str) + ")")),
        "product": dict(zip(t["dim_product"].product_id, t["dim_product"].product_name)),
    }

    def rows(df, keys, min_annual=None):
        out = []
        for k, r in df.iterrows():
            k = k if isinstance(k, tuple) else (k,)
            ann = annual_op(r["var_OP"], per["months"], False)
            if min_annual is not None and abs(ann) < min_annual:
                continue
            d = {kk: v for kk, v in zip(keys, k)}
            d.update({f"ytd_var_{m}": r2(r[f"var_{m}"]) for m in METRICS})
            d["month_var_OP"] = r2(r["mvar_OP"])
            d["annualised_OP"] = r2(ann)
            d["ytd_actual_OP"], d["ytd_budget_OP"], d["py_ytd_OP"] = r2(r["act_OP"]), r2(r["bud_OP"]), r2(r["py_OP"])
            if any(abs(d[f"ytd_var_{m}"] or 0) >= 0.05 for m in METRICS):
                out.append(d)
        return sorted(out, key=lambda x: -abs(x["annualised_OP"] or 0))

    tot_co = variance(f, per, [])
    tot_org = variance(f, per, ["org_id"])
    totals = []
    for oid, r in [("CO", tot_co.iloc[0])] + [(o, tot_org.loc[o]) for o in leaf if o in tot_org.index]:
        totals.append({"org_id": oid, **{f"ytd_actual_{m}": r2(r[f"act_{m}"]) for m in METRICS},
                       **{f"ytd_budget_{m}": r2(r[f"bud_{m}"]) for m in METRICS},
                       **{f"ytd_var_{m}": r2(r[f"var_{m}"]) for m in METRICS},
                       **{f"month_var_{m}": r2(r[f"mvar_{m}"]) for m in METRICS},
                       **{f"py_ytd_{m}": r2(r[f"py_{m}"]) for m in METRICS}})

    half = threshold / 2  # show slightly smaller cells too, so the AI can group them into one Insight
    cuts = {
        "by_customer": rows(variance(f[f.customer_id != "NA"], per, ["customer_id"]), ["customer_id"], half),
        "by_customer_product": rows(variance(f[f.customer_id != "NA"], per, ["customer_id", "product_id"]), ["customer_id", "product_id"], half),
        "by_product": rows(variance(f[f.product_id != "NA"], per, ["product_id"]), ["product_id"], half),
        "by_org_account": rows(variance(f[f.customer_id == "NA"], per, ["org_id", "account_id"]), ["org_id", "account_id"], half),  # accounts without customer detail
        "by_org_customer": rows(variance(f[f.customer_id != "NA"], per, ["org_id", "customer_id"]), ["org_id", "customer_id"], half),
    }
    evidence = build_evidence(t, per)
    pack = {
        "as_of_period": per["as_of"], "fiscal_year": per["fiscal_year"], "months_elapsed": per["months"],
        "ytd_periods": per["ytd"], "unit": "JPY millions (detail evidence: whole JPY, quantities in their own unit)",
        "rules": {"annual_op_threshold": threshold, "max_insights": max_insights,
                  "annualised_formula": f"YTD OP variance / {per['months']} x 12 (one-off Insights: YTD)"},
        "names": names,
        "totals": totals,
        "variance_cuts": cuts,
        "evidence": evidence,
        "prior_insights": prior_points or [],
    }
    return pack, f, leaf, names


def build_evidence(t, per):
    ev = {}
    s = t.get("fact_sales")
    if s is not None and len(s):
        def agg(df):
            g = df.groupby(["org_id", "customer_id", "product_id"]).agg(qty=("quantity", "sum"), amt=("sales_amount_jpy", "sum"), cost=("cost_amount_jpy", "sum"))
            return g
        a, p = agg(s[s.period_id.isin(per["ytd"])]), agg(s[s.period_id.isin(per["py"])])
        idx = a.index.union(p.index); a, p = a.reindex(idx, fill_value=0), p.reindex(idx, fill_value=0)
        out = []
        for k in idx:
            qa, qp = a.loc[k, "qty"], p.loc[k, "qty"]
            row = {"key": f"sales:{k[0]}:{k[1]}:{k[2]}", "org_id": k[0], "customer_id": k[1], "product_id": k[2],
                   "ytd_qty": round(float(qa)), "py_ytd_qty": round(float(qp)), "qty_change": round(float(qa - qp)),
                   "qty_change_pct": r2((qa - qp) / qp * 100) if qp else None,
                   "ytd_avg_price_jpy": r2(a.loc[k, "amt"] / qa) if qa else None, "py_avg_price_jpy": r2(p.loc[k, "amt"] / qp) if qp else None,
                   "ytd_avg_cost_jpy": r2(a.loc[k, "cost"] / qa) if qa else None, "py_avg_cost_jpy": r2(p.loc[k, "cost"] / qp) if qp else None}
            if row["ytd_avg_price_jpy"] and row["py_avg_price_jpy"]:
                row["price_change_pct"] = r2((row["ytd_avg_price_jpy"] / row["py_avg_price_jpy"] - 1) * 100)
            out.append(row)
        ev["sales_ytd_vs_py"] = out
    pu = t.get("fact_purchase")
    if pu is not None and len(pu):
        std = dict(zip(t["dim_material"].material_id, t["dim_material"].std_unit_price_jpy)) if t.get("dim_material") is not None else {}
        mname = dict(zip(t["dim_material"].material_id, t["dim_material"].material_name)) if t.get("dim_material") is not None else {}
        out = []
        for (org, mat, cur), df in pu[pu.period_id.isin(per["ytd"] + per["py"])].groupby(["org_id", "material_id", "currency_code"]):
            a, p = df[df.period_id.isin(per["ytd"])], df[df.period_id.isin(per["py"])]
            def st(d):
                q = d.quantity.sum()
                return (q, d.amount_fc.sum() / q if q else None, d.purchase_amount_jpy.sum() / q if q else None,
                        (d.amount_fc * d.exchange_rate).sum() / d.amount_fc.sum() if d.amount_fc.sum() else None, d.purchase_amount_jpy.sum())
            qa, fca, jpa, fxa, amta = st(a); qp, fcp, jpp, fxp, amtp = st(p)
            sp = std.get(mat)
            row = {"key": f"purchase:{org}:{mat}:{cur}", "org_id": org, "material_id": mat, "material_name": mname.get(mat), "currency": cur,
                   "ytd_qty": round(float(qa)), "py_ytd_qty": round(float(qp)),
                   "ytd_avg_price_fc": r2(fca), "py_avg_price_fc": r2(fcp), "ytd_avg_fx": r2(fxa) if cur != "JPY" else None, "py_avg_fx": r2(fxp) if cur != "JPY" else None,
                   "ytd_avg_price_jpy": r2(jpa), "py_avg_price_jpy": r2(jpp), "std_price_jpy": r2(sp) if sp is not None else None,
                   "ytd_amount_jpy_m": r2(amta / 1e6)}
            if sp and jpa:
                row["vs_std_pct"] = r2((jpa / float(sp) - 1) * 100)
                row["price_variance_jpy_m"] = r2((jpa - float(sp)) * qa / 1e6)
            if fca and fcp:
                row["fc_price_change_pct"] = r2((fca / fcp - 1) * 100)
            if cur != "JPY" and fxa and fxp:
                row["fx_change_pct"] = r2((fxa / fxp - 1) * 100)
            out.append(row)
        ev["purchase_ytd_vs_py"] = out
    pr = t.get("fact_production")
    if pr is not None and len(pr):
        out = []
        for org, df in pr.groupby("org_id"):
            def st(d):
                mat = d[d.trade_pattern_name == "RM to WIP"].qty_out.sum(); fg = d[d.trade_pattern_name == "WIP to FG"].qty_in.sum()
                return mat, fg, (mat / fg if fg else None)
            ma, fa, ra = st(df[df.period_id.isin(per["ytd"])]); mp, fp, rp = st(df[df.period_id.isin(per["py"])])
            out.append({"key": f"production:{org}", "org_id": org, "ytd_material_issued": round(float(ma)), "ytd_finished_goods": round(float(fa)),
                        "ytd_material_per_unit": r2(ra), "py_material_per_unit": r2(rp),
                        "material_per_unit_change_pct": r2((ra / rp - 1) * 100) if ra and rp else None})
        ev["production_ytd_vs_py"] = out
    ej = t.get("fact_expense_journal")
    if ej is not None and len(ej):
        a = ej[ej.period_id.isin(per["ytd"])].groupby(["org_id", "account_id", "expense_category"]).amount_jpy.sum()
        p = ej[ej.period_id.isin(per["py"])].groupby(["org_id", "account_id", "expense_category"]).amount_jpy.sum()
        idx = a.index.union(p.index); a, p = a.reindex(idx, fill_value=0), p.reindex(idx, fill_value=0)
        out = []
        for k in idx:
            ch = (a[k] - p[k]) / 1e6
            out.append({"key": f"expense:{k[0]}:{k[1]}:{k[2]}", "org_id": k[0], "account_id": k[1], "category": k[2],
                        "ytd_jpy_m": r2(a[k] / 1e6), "py_ytd_jpy_m": r2(p[k] / 1e6), "change_jpy_m": r2(ch),
                        "change_pct": r2((a[k] / p[k] - 1) * 100) if p[k] else None})
        ev["expense_ytd_vs_py"] = sorted(out, key=lambda x: -abs(x["change_jpy_m"] or 0))
    return ev


def docs_text(doc_content, limit=40000):
    if doc_content is None or not len(doc_content):
        return ""
    parts = []
    for _, r in doc_content.sort_values(["file_name", "unit_no"]).iterrows():
        txt = f"### {r.file_name} — {r.unit_type} {r.unit_no}: {r.title or ''}\n{r.text or ''}"
        if isinstance(r.get("notes"), str) and r.notes.strip():
            txt += f"\nNotes: {r.notes}"
        parts.append(txt)
    s = "\n\n".join(parts)
    return s[:limit]


# ------------------------------------------------------------------ the AI request
SUBMIT_TOOL = {
    "name": "submit_analysis",
    "description": "Submit the monthly analysis. All figures are calculated by the program from the filters you give; you choose and explain.",
    "input_schema": {
        "type": "object",
        "required": ["insights", "summaries"],
        "properties": {
            "insights": {"type": "array", "items": {
                "type": "object",
                "required": ["type", "title", "filter", "gap_dimension", "indicator_metric_id", "one_off", "causes"],
                "properties": {
                    "continues_point_id": {"type": ["string", "null"], "description": "ID of a prior Insight this continues, else null"},
                    "type": {"enum": ["ISSUE", "OPPORTUNITY"]},
                    "title": {"type": "string", "description": "Short title, max 70 characters, no figures"},
                    "filter": {"type": "object", "description": "Slice of fact_financial: lists of ids. Keys: org_id, account_id, customer_id, product_id",
                               "properties": {k: {"type": "array", "items": {"type": "string"}} for k in FILTER_KEYS}},
                    "gap_dimension": {"enum": ["CUSTOMER", "PRODUCT", "ACCOUNT"]},
                    "indicator_metric_id": {"enum": ["REV", "GP", "SGA"]},
                    "one_off": {"type": "boolean", "description": "true for timing effects (delayed or pulled-forward orders/shipments) and single events: the gap will not repeat every month"},
                    "causes": {"type": "array", "items": {
                        "type": "object", "required": ["org_id", "filter", "text"],
                        "properties": {
                            "org_id": {"type": "string", "description": "Department (leaf organization) the cause belongs to"},
                            "filter": {"type": "object", "description": "Sub-slice of the Insight filter for this cause",
                                       "properties": {k: {"type": "array", "items": {"type": "string"}} for k in FILTER_KEYS}},
                            "evidence_key": {"type": ["string", "null"], "description": "key of one evidence row that shows the quantity or price, else null"},
                            "text": {"type": "string", "description": "One or two sentences. Facts from the data; anything not shown by the data is stated as a likely cause."},
                        }}},
                }}},
            "summaries": {"type": "array", "items": {
                "type": "object", "required": ["org_id", "text"],
                "properties": {"org_id": {"type": "string"}, "text": {"type": "string", "description": "60-110 words"}}}},
        },
    },
}


def system_prompt(per, threshold, max_insights):
    return f"""You are the monthly performance analyst of an AI performance management system. You analyse fiscal year {per['fiscal_year']} year-to-date (YTD, {per['months']} months to period {per['as_of']}) actual versus budget and write the Insights shown to management.

How to work:
1. Find the gaps behind the YTD operating profit (OP) variance in variance_cuts. An Insight is an ISSUE (OP below budget) or an OPPORTUNITY (OP above budget).
2. Define each Insight by a filter on fact_financial (org_id, account_id, customer_id, product_id lists). The program calculates every figure from your filter, so the filter must describe exactly the gap you mean. Group cells that share one business reason (e.g. the same customer in two departments). Two Insights must never cover the same fact rows. For a customer or product gap, filter by customer_id / product_id (and org_id if needed) but not by account_id, so revenue and cost of sales stay together; use account_id for accounts without customer detail (material price and production variances, SG&A).
3. Keep only Insights whose annualised OP impact (YTD OP variance / {per['months']} x 12; one-off: YTD) is at least {threshold} in absolute value. At most {max_insights} Insights, largest first. The rest stays as "Other".
4. For each Insight give causes per department (org_id = a department that has part of the gap). Use evidence (quantities, prices, currencies, FX, yields, expense categories versus prior year) and the company documents (budget assumptions such as volumes, material prices and FX rates; action plans). Say what the data shows; anything the data cannot prove is written as a likely cause. When you quote a document figure, name the file and sheet or slide.
5. Write a summary for the company (org_id CO) and for each department in totals: the YTD OP position against budget, the main Insights and what management should look at. 60-110 words each.
6. one_off: set true when the gap will not repeat every month: a timing effect (orders or shipments delayed or pulled forward, a late launch) or a single event. Its annual impact then stays at the YTD amount instead of being extrapolated. If your cause text says the gap is a delay or a timing effect, one_off must be true.
7. If prior_insights exist and a gap continues, set continues_point_id to its ID.

Writing rules: plain business English for managers; amounts in JPY millions written like "JPY 12.3M" or "-12.3M"; only quote figures that appear in the data or documents given to you (rounded to one decimal at most); no markdown. Titles describe the gap without figures, e.g. "Volume decline at Customer B (Japan and Thailand)".

Call submit_analysis once with the complete result."""


# ------------------------------------------------------------------ validation and figures
def mask(f, flt):
    m = pd.Series(True, index=f.index)
    for k in FILTER_KEYS:
        v = (flt or {}).get(k)
        if v:
            m &= f[k].isin(v)
    return m


def slice_var(f, per, m):
    sub = f[m]
    v = variance(sub, per, []) if len(sub) else None
    if v is None:
        return {mt: 0.0 for mt in METRICS}, {mt: 0.0 for mt in METRICS}
    r = v.iloc[0]
    return {mt: float(r[f"var_{mt}"]) for mt in METRICS}, {mt: float(r[f"mvar_{mt}"]) for mt in METRICS}


NUM_RE = re.compile(r"[-−]?\d[\d,]*(?:\.\d+)?")


def numbers_in(text):
    s = re.sub(r"(?<![\d.])20\d{2}(?!\d)", " ", str(text))   # years (also inside names such as Budget_FY2027.xlsx)
    s = re.sub(r"\b(?:IS|ACT|EV|C|P|M|S)-?\d+[\w-]*\b", " ", s)    # ids such as C02, P01, IS-001
    out = []
    for t in NUM_RE.findall(s):
        try:
            out.append(float(t.replace("−", "-").replace(",", "")))
        except ValueError:
            pass
    return out


def known_numbers(*objs):
    nums = set()
    for o in objs:
        for n in numbers_in(json.dumps(o, ensure_ascii=False) if not isinstance(o, str) else o):
            nums.add(round(abs(n), 4))
    return nums


def unknown_numbers(text, known):
    bad = []
    for n in numbers_in(text):
        a = abs(n)
        if a <= 12 and float(a).is_integer():
            continue
        if any(abs(k - a) < 0.051 or (abs(k - a) < 0.5 and float(a).is_integer()) for k in known):
            continue
        bad.append(n)
    return bad


def validate(result, f, per, leaf, threshold, max_insights, known, valid_ids):
    errs = []
    ins = result.get("insights") or []
    if len(ins) > max_insights:
        errs.append(f"{len(ins)} Insights; at most {max_insights} allowed.")
    used = pd.Series(False, index=f.index)
    calc = []
    for i, x in enumerate(ins, 1):
        tag = f"Insight {i} ({x.get('title', '')})"
        flt = x.get("filter") or {}
        for k, v in flt.items():
            if k not in FILTER_KEYS:
                errs.append(f"{tag}: unknown filter key {k}.")
            elif v:
                badv = [y for y in v if y not in valid_ids[k]]
                if badv:
                    errs.append(f"{tag}: unknown {k} {badv}.")
        if not any(flt.get(k) for k in FILTER_KEYS):
            errs.append(f"{tag}: the filter is empty.")
        m = mask(f, flt) & f.period_id.isin(per["ytd"])
        if not m.any():
            errs.append(f"{tag}: the filter matches no data."); calc.append(None); continue
        overlap = (m & used).sum()
        if overlap:
            errs.append(f"{tag}: its filter overlaps an earlier Insight ({overlap} fact rows). Make the filters disjoint.")
        used |= m
        ytd, mon = slice_var(f, per, mask(f, flt))
        ann = annual_op(ytd["OP"], per["months"], bool(x.get("one_off")))
        if abs(ann) < threshold:
            errs.append(f"{tag}: annualised OP impact {ann:.1f} is below the threshold {threshold}.")
        if x.get("type") == "ISSUE" and ytd["OP"] >= 0 or x.get("type") == "OPPORTUNITY" and ytd["OP"] <= 0:
            errs.append(f"{tag}: type {x.get('type')} but YTD OP impact is {ytd['OP']:.2f}.")
        if len(x.get("title", "")) > 90:
            errs.append(f"{tag}: title is longer than 90 characters.")
        for c in x.get("causes") or []:
            if c.get("org_id") not in leaf:
                errs.append(f"{tag}: cause org_id {c.get('org_id')} is not a department.")
            cm = mask(f, {**(c.get("filter") or {}), "org_id": [c.get("org_id")]}) & mask(f, flt)
            if not (cm & f.period_id.isin(per["ytd"])).any():
                errs.append(f"{tag}: cause for {c.get('org_id')} matches no data inside the Insight filter.")
            bad = unknown_numbers(c.get("text", ""), known)
            if bad:
                errs.append(f"{tag}: cause text has figures not found in the data: {bad}.")
        bad = unknown_numbers(x.get("title", ""), known)
        if bad:
            errs.append(f"{tag}: title has figures not found in the data: {bad}.")
        calc.append({"ytd": ytd, "month": mon, "annual": ann})
    for s in result.get("summaries") or []:
        if s.get("org_id") not in ["CO"] + leaf:
            errs.append(f"Summary for unknown org {s.get('org_id')}.")
        bad = unknown_numbers(s.get("text", ""), known | {round(abs(c["annual"]), 4) for c in calc if c} )
        if bad:
            errs.append(f"Summary {s.get('org_id')}: figures not found in the data: {bad}.")
    if not any(s.get("org_id") == "CO" for s in result.get("summaries") or []):
        errs.append("No company summary (org_id CO).")
    return errs, calc


# ------------------------------------------------------------------ output tables
def build_outputs(result, calc, f, per, leaf, run_id, next_no, ev_idx, prior_raised=None):
    prior_raised = prior_raised or {}
    as_of = per["as_of"]
    points, snaps, causes, comments, texts = [], [], [], [], []

    def comment(cid, ctype, org, etype, eid, text, metric=None):
        comments.append({"comment_id": cid, "run_id": run_id, "as_of_period_id": as_of, "org_id": org, "comment_type": ctype,
                         "entity_type": etype, "entity_id": eid, "metric_id": metric, "base_language": "en", "version": 1, "is_current": True})
        texts.append({"comment_id": cid, "language_code": "en", "text": text, "is_base": True, "translated_at": None, "reviewed_by": None})

    def snap(pid, ytd, mon, ann):
        for mt in METRICS:
            snaps.append({"point_id": pid, "as_of_period_id": as_of, "metric_id": mt, "impact_ytd": r2(ytd[mt]),
                          "impact_month": r2(mon[mt]), "overall_impact_annual_op": r2(ann)})

    order = sorted(range(len(result["insights"])), key=lambda i: -abs(calc[i]["annual"]))
    n = next_no
    cause_no = 0
    for i in order:
        x, c = result["insights"][i], calc[i]
        cont = x.get("continues_point_id")
        if cont:
            pid, no = cont, int(cont.split("-")[1])
            raised = prior_raised.get(cont, as_of)
        else:
            pid, no, raised = f"IS-{n:03d}", n, as_of
            n += 1
        flt = {k: v for k, v in (x.get("filter") or {}).items() if v}
        title_id = f"CM-TITLE-{pid}"
        points.append({"point_id": pid, "parent_point_id": None, "point_no": no, "org_id": "CO", "point_type": x["type"], "status": "OPEN",
                       "raised_period_id": raised, "title_comment_id": title_id, "gap_dimension": x["gap_dimension"],
                       "indicator_metric_id": x["indicator_metric_id"], "indicator_filter": json.dumps(flt), "one_off": bool(x.get("one_off")),
                       "as_of_period_id": as_of, "run_id": run_id})
        snap(pid, c["ytd"], c["month"], c["annual"])
        comment(title_id, "POINT_TITLE", "CO", "point", pid, x["title"])
        for org in leaf:
            cflt = {**flt, "org_id": [org]} if not flt.get("org_id") or org in flt["org_id"] else None
            if cflt is None:
                continue
            ytd, mon = slice_var(f, per, mask(f, cflt))
            if all(abs(ytd[mt]) < 0.05 for mt in METRICS):
                continue
            kid = f"{pid}-{org}"
            points.append({"point_id": kid, "parent_point_id": pid, "point_no": no, "org_id": org, "point_type": x["type"], "status": "OPEN",
                           "raised_period_id": raised, "title_comment_id": title_id, "gap_dimension": x["gap_dimension"],
                           "indicator_metric_id": x["indicator_metric_id"], "indicator_filter": json.dumps(cflt), "one_off": bool(x.get("one_off")),
                           "as_of_period_id": as_of, "run_id": run_id})
            snap(kid, ytd, mon, annual_op(ytd["OP"], per["months"], bool(x.get("one_off"))))
            for cs in [cs for cs in x.get("causes") or [] if cs.get("org_id") == org]:
                cause_no += 1
                cid = f"CS-{as_of}-{cause_no:02d}"
                sflt = {**{k: v for k, v in (cs.get("filter") or {}).items() if v}, "org_id": [org]}
                cytd, _ = slice_var(f, per, mask(f, sflt) & mask(f, flt))
                q, unit = quantity_from(cs.get("evidence_key"), ev_idx)
                causes.append({"cause_id": cid, "point_id": kid, "as_of_period_id": as_of, "sort_order": cause_no, "quantity_value": q,
                               "quantity_unit": unit, "impact_rev": r2(cytd["REV"]), "impact_gp": r2(cytd["GP"]), "impact_sga": r2(cytd["SGA"]),
                               "impact_op": r2(cytd["OP"]), "evidence_ref": f"fact_financial {json.dumps(sflt)} YTD vs budget" + (f"; {cs['evidence_key']}" if cs.get("evidence_key") else ""),
                               "comment_id": f"CM-CAUSE-{cid}"})
                comment(f"CM-CAUSE-{cid}", "POINT_CAUSE", org, "point_cause", cid, cs["text"])
    for s in result.get("summaries") or []:
        comment(f"CM-SUM-{as_of}-{s['org_id']}", "A01_SUMMARY", s["org_id"], "org", s["org_id"], s["text"])
    return {"app_point": pd.DataFrame(points), "app_point_impact_snapshot": pd.DataFrame(snaps), "app_point_cause": pd.DataFrame(causes),
            "ai_comment": pd.DataFrame(comments), "ai_comment_text": pd.DataFrame(texts)}


def evidence_index(pack):
    idx = {}
    for rows in pack["evidence"].values():
        for r in rows:
            idx[r["key"]] = r
    return idx


def quantity_from(key, idx):
    r = idx.get(key) if key else None
    if not r:
        return None, None
    if key.startswith("sales:"):
        return r.get("qty_change"), "units vs prior year"
    if key.startswith("purchase:"):
        if r.get("vs_std_pct") is not None:
            return r["vs_std_pct"], "% vs standard price"
        return r.get("fc_price_change_pct"), "% price vs prior year"
    if key.startswith("production:"):
        return r.get("material_per_unit_change_pct"), "% material per unit vs prior year"
    if key.startswith("expense:"):
        return r.get("change_pct"), "% vs prior year"
    return None, None


def check_outputs(out, f, per):
    """Reconciliation: children add up to their parent for every Metric."""
    errs = []
    s = out["app_point_impact_snapshot"]
    p = out["app_point"]
    for _, par in p[p.parent_point_id.isna()].iterrows():
        kids = p[p.parent_point_id == par.point_id].point_id
        for mt in METRICS:
            a = s[(s.point_id == par.point_id) & (s.metric_id == mt)].impact_ytd.sum()
            b = s[(s.point_id.isin(kids)) & (s.metric_id == mt)].impact_ytd.sum()
            if abs(a - b) > 0.05 * max(1, len(kids)):
                errs.append(f"{par.point_id} {mt}: parent {a} vs departments {b:.2f}")
    return errs


# ------------------------------------------------------------------ calling Claude (with up to N corrections)
def run_ai(client, model, system, pack, docs, check, max_rounds=3, max_tokens=16000, log=print):
    """check(result) -> list of errors. Returns (result, errors, usage, rounds)."""
    user = ("Data for the analysis (JSON):\n" + json.dumps(pack, ensure_ascii=False, separators=(",", ":")) +
            "\n\nCompany documents (text extracted from SharePoint files):\n" + (docs or "(none)"))
    msgs = [{"role": "user", "content": user}]
    usage = {"input_tokens": 0, "output_tokens": 0, "calls": 0}
    result, errs = None, ["no answer"]
    for rnd in range(1, max_rounds + 1):
        # tool_choice stays "auto": some models (e.g. Opus 5.5) reject a forced tool; the prompt asks for the call instead.
        resp = client.messages.create(model=model, max_tokens=max_tokens, system=system, tools=[SUBMIT_TOOL], messages=msgs)
        usage["calls"] += 1
        usage["input_tokens"] += resp.usage.input_tokens
        usage["output_tokens"] += resp.usage.output_tokens
        if resp.stop_reason == "max_tokens":
            raise RuntimeError("The answer was cut off (max_tokens). Raise MAX_TOKENS or lower MAX_INSIGHTS.")
        use = next((b for b in resp.content if b.type == "tool_use" and b.name == "submit_analysis"), None)
        if use is None:
            log(f"round {rnd}: no submit_analysis call; asking again")
            errs = ["Claude answered without calling submit_analysis."]
            msgs += [{"role": "assistant", "content": resp.content},
                     {"role": "user", "content": "Do not answer in text. Call the submit_analysis tool now with the complete result."}]
            continue
        result = use.input
        errs = check(result)
        log(f"round {rnd}: {len(result.get('insights') or [])} Insights, {len(errs)} problem(s)")
        if not errs:
            break
        for e in errs:
            log("  - " + e)
        msgs += [{"role": "assistant", "content": resp.content},
                 {"role": "user", "content": [{"type": "tool_result", "tool_use_id": use.id, "is_error": True,
                   "content": "The program rejected the analysis. Fix these problems and call submit_analysis again with the complete result:\n- " + "\n- ".join(errs)}]}]
    return result, errs, usage, rnd


# ------------------------------------------------------------------ output schemas (Spark DDL) and row conversion
SCHEMAS = {
    "ai_run": "run_id STRING, run_type STRING, as_of_period_id INT, model_name STRING, prompt_version STRING, source_load_id STRING, status STRING, started_at TIMESTAMP, finished_at TIMESTAMP, input_tokens BIGINT, output_tokens BIGINT, api_calls INT, rounds INT, insights INT, problems STRING",
    "app_point": "point_id STRING, parent_point_id STRING, point_no INT, org_id STRING, point_type STRING, status STRING, raised_period_id INT, title_comment_id STRING, gap_dimension STRING, indicator_metric_id STRING, indicator_filter STRING, one_off BOOLEAN, as_of_period_id INT, run_id STRING",
    "app_point_impact_snapshot": "point_id STRING, as_of_period_id INT, metric_id STRING, impact_ytd DOUBLE, impact_month DOUBLE, overall_impact_annual_op DOUBLE",
    "app_point_cause": "cause_id STRING, point_id STRING, as_of_period_id INT, sort_order INT, quantity_value DOUBLE, quantity_unit STRING, impact_rev DOUBLE, impact_gp DOUBLE, impact_sga DOUBLE, impact_op DOUBLE, evidence_ref STRING, comment_id STRING",
    "ai_comment": "comment_id STRING, run_id STRING, as_of_period_id INT, org_id STRING, comment_type STRING, entity_type STRING, entity_id STRING, metric_id STRING, base_language STRING, version INT, is_current BOOLEAN",
    "ai_comment_text": "comment_id STRING, language_code STRING, text STRING, is_base BOOLEAN, translated_at TIMESTAMP, reviewed_by STRING",
}


def ddl_fields(ddl):
    return [tuple(p.strip().split(" ", 1)) for p in ddl.split(",")]


def to_rows(df, ddl):
    """pandas → list of tuples in schema order, with NaN → None and values cast to the column type."""
    fields = ddl_fields(ddl)
    out = []
    for rec in df.to_dict("records"):
        row = []
        for name, typ in fields:
            v = rec.get(name)
            if v is None or (isinstance(v, float) and math.isnan(v)) or (v is pd.NaT):
                row.append(None)
            elif typ in ("INT", "BIGINT"):
                row.append(int(v))
            elif typ == "DOUBLE":
                row.append(float(v))
            elif typ == "BOOLEAN":
                row.append(bool(v))
            elif typ == "TIMESTAMP":
                row.append(pd.Timestamp(v).to_pydatetime())   # Spark does not accept pandas Timestamp
            elif typ == "STRING":
                row.append(str(v))
            else:
                row.append(v)
        out.append(tuple(row))
    return out


def numeric(df):
    """Spark DECIMAL columns arrive as decimal.Decimal objects; turn them into floats."""
    import decimal
    for c in df.columns:
        if df[c].dtype == object:
            s = df[c].dropna()
            if len(s) and isinstance(s.iloc[0], decimal.Decimal):
                df[c] = df[c].astype(float)
    return df
