/*
 * Measures layer — JavaScript stand-in for the Power BI semantic model measures
 * described in docs/data-model.md §5. Every screen reads numbers ONLY through
 * these functions so the mockup behaves like the future DAX model.
 *
 * Works in the browser (window.Measures) and in Node (globalThis.Measures),
 * so the mock-data generator can freeze Forecast versions with the same logic.
 */
(function (root) {
  'use strict';

  const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
  const sum = (arr, f) => r2(arr.reduce((a, x) => a + (f ? f(x) : x), 0));
  const METRICS = ['REV', 'GP', 'SGA', 'OP'];

  function build(db) {
    const M = { db, METRICS, r2 };

    /* ---------- Organization ---------- */
    const orgById = new Map(db.dim_organization.map((o) => [o.org_id, o]));
    const children = new Map();
    db.dim_organization.forEach((o) => {
      if (!o.parent_org_id) return;
      if (!children.has(o.parent_org_id)) children.set(o.parent_org_id, []);
      children.get(o.parent_org_id).push(o.org_id);
    });
    const leafCache = new Map();
    function leafOrgs(orgId) {
      if (leafCache.has(orgId)) return leafCache.get(orgId);
      const o = orgById.get(orgId);
      const res = o.is_leaf ? [orgId] : (children.get(orgId) || []).flatMap(leafOrgs);
      leafCache.set(orgId, res);
      return res;
    }
    function inScope(orgId, scopeOrgId) {
      const a = orgById.get(orgId), s = orgById.get(scopeOrgId);
      if (!a || !s) return false;
      return a.org_path === s.org_path || a.org_path.startsWith(s.org_path + '|');
    }
    M.org = (id) => orgById.get(id);
    M.children = (id) => children.get(id) || [];
    M.leafOrgs = leafOrgs;
    M.inScope = inScope;

    const applic = new Map(db.org_metric_applicability.map((r) => [r.org_id + '|' + r.metric_id, r.is_applicable]));
    M.isApplicable = (orgId, metricId) => {
      const v = applic.get(orgId + '|' + metricId);
      if (v !== undefined) return v;
      return leafOrgs(orgId).some((l) => applic.get(l + '|' + metricId));
    };

    /* ---------- Periods ---------- */
    const periodById = new Map(db.dim_fiscal_period.map((p) => [p.period_id, p]));
    M.period = (id) => periodById.get(id);
    M.fyPeriods = (fy) => db.dim_fiscal_period
      .filter((p) => p.fiscal_year === fy)
      .sort((a, b) => a.fiscal_month_no - b.fiscal_month_no)
      .map((p) => p.period_id);
    M.ytdPeriods = (pid) => {
      const p = periodById.get(pid);
      return M.fyPeriods(p.fiscal_year).filter((x) => periodById.get(x).fiscal_month_no <= p.fiscal_month_no);
    };
    M.closedPeriods = () => db.dim_fiscal_period.filter((p) => p.is_closed).map((p) => p.period_id).sort();
    M.latestClosed = () => M.closedPeriods().slice(-1)[0];
    M.prevPeriod = (pid) => {
      const all = db.dim_fiscal_period.map((p) => p.period_id).sort();
      const i = all.indexOf(pid);
      return i > 0 ? all[i - 1] : null;
    };

    /* ---------- Financial facts ---------- */
    const signMap = new Map();
    db.account_metric_map.forEach((r) => {
      if (!signMap.has(r.account_id)) signMap.set(r.account_id, {});
      signMap.get(r.account_id)[r.metric_id] = r.sign;
    });
    M.accountSign = (acct, metric) => (signMap.get(acct) || {})[metric] || 0;

    const factIdx = new Map();
    db.fact_financial.forEach((f) => {
      const k = f.scenario_id + '|' + f.period_id;
      if (!factIdx.has(k)) factIdx.set(k, []);
      factIdx.get(k).push(f);
    });

    /** Σ amount × sign for scenario / periods / org scope / metric, optional row filter. */
    function factValue(scenario, periods, orgId, metric, filter) {
      const leaves = new Set(leafOrgs(orgId));
      let s = 0;
      for (const p of periods) {
        for (const f of factIdx.get(scenario + '|' + p) || []) {
          if (!leaves.has(f.org_id)) continue;
          const sg = M.accountSign(f.account_id, metric);
          if (!sg) continue;
          if (filter && !filter(f)) continue;
          s += f.amount * sg;
        }
      }
      return r2(s);
    }
    /** Group Σ amount × sign by a fact column. */
    function factGroup(scenario, periods, orgId, metric, key, filter) {
      const leaves = new Set(leafOrgs(orgId));
      const out = {};
      for (const p of periods) {
        for (const f of factIdx.get(scenario + '|' + p) || []) {
          if (!leaves.has(f.org_id)) continue;
          const sg = M.accountSign(f.account_id, metric);
          if (!sg || (filter && !filter(f))) continue;
          out[f[key]] = (out[f[key]] || 0) + f.amount * sg;
        }
      }
      Object.keys(out).forEach((k) => (out[k] = r2(out[k])));
      return out;
    }
    M.factValue = factValue;
    M.factGroup = factGroup;

    M.actualYTD = (orgId, pid, metric) => factValue('ACT', M.ytdPeriods(pid), orgId, metric);
    M.budgetYTD = (orgId, pid, metric) => factValue('BUD', M.ytdPeriods(pid), orgId, metric);
    M.budgetAnnual = (orgId, fy, metric) => factValue('BUD', M.fyPeriods(fy), orgId, metric);
    M.varianceYTD = (orgId, pid, metric) => r2(M.actualYTD(orgId, pid, metric) - M.budgetYTD(orgId, pid, metric));
    M.varianceMonth = (orgId, pid, metric) => r2(factValue('ACT', [pid], orgId, metric) - factValue('BUD', [pid], orgId, metric));
    M.isFavorable = (metric, variance) => {
      const d = db.dim_metric.find((m) => m.metric_id === metric).favorable_direction;
      return variance * d > 0;
    };
    M.kpi = (orgId, pid, metric) => {
      const actual = M.actualYTD(orgId, pid, metric);
      const budget = M.budgetYTD(orgId, pid, metric);
      const variance = r2(actual - budget);
      return { metric, applicable: M.isApplicable(orgId, metric), actual, budget, variance, favorable: M.isFavorable(metric, variance) };
    };

    /* ---------- Points ---------- */
    const pointById = new Map(db.app_point.map((p) => [p.point_id, p]));
    const snapIdx = new Map();
    db.app_point_impact_snapshot.forEach((s) => {
      const k = s.point_id + '|' + s.as_of_period_id;
      if (!snapIdx.has(k)) snapIdx.set(k, { overall: s.overall_impact_annual_op, impacts: {}, month: {} });
      snapIdx.get(k).impacts[s.metric_id] = s.impact_ytd;
      snapIdx.get(k).month[s.metric_id] = s.impact_month ?? null;
    });
    M.point = (id) => pointById.get(id);
    M.pointChildren = (id) => db.app_point.filter((p) => p.parent_point_id === id);
    M.pointSnapshot = (id, pid) => snapIdx.get(id + '|' + pid) || null;

    /** Points visible for a scope: company → parent Points; other levels → child Points in scope. */
    M.pointsFor = (orgId, pid) => {
      const lvl = orgById.get(orgId).org_level;
      const list = lvl === 1
        ? db.app_point.filter((p) => !p.parent_point_id)
        : db.app_point.filter((p) => p.parent_point_id && inScope(p.org_id, orgId));
      return list.filter((p) => M.pointSnapshot(p.point_id, pid)).map((p) => M.pointRow(p.point_id, pid, orgId));
    };
    /** Order of the Insight list (A-01, and previous / next in A-02): by Insight number, whatever the impact. */
    M.byPointNo = (a, b) => a.point.point_no - b.point.point_no || a.point.point_id.localeCompare(b.point.point_id);
    M.pointOrgs = (id) => {
      const p = pointById.get(id);
      return p.parent_point_id ? [p.org_id] : M.pointChildren(id).map((c) => c.org_id);
    };
    M.pointRow = (id, pid, scopeOrgId) => {
      const p = pointById.get(id);
      const snap = M.pointSnapshot(id, pid);
      const initial = M.pointSnapshot(id, p.raised_period_id);
      const prevPid = M.prevPeriod(pid);
      const prev = prevPid ? M.pointSnapshot(id, prevPid) : null;
      const acts = M.actionsForPoint(id).filter((a) => !scopeOrgId || inScope(a.owner_org_id, scopeOrgId));
      const executing = acts.filter((a) => M.isOnBoard(a, pid));
      const planned = sum(executing, (a) => M.actionTotals(a.action_id, pid, 'OP').planAnnual);
      const actual = sum(executing, (a) => M.actionTotals(a.action_id, pid, 'OP').actualToDate);
      // A-01 second row (concept slide 38): change since the Point was raised and since last month.
      // Metric columns compare the single-month impact (YTD impacts only accumulate, so they can't
      // show improvement); the overall column compares the annualized OP impact. A Point raised in
      // the selected month has no comparison yet (isNew).
      const isNew = p.raised_period_id === pid;
      const vsInit = {}, vsPrev = {};
      METRICS.forEach((m) => {
        const cur = snap.month[m] ?? 0;
        vsInit[m] = initial && !isNew ? r2(cur - (initial.month[m] ?? 0)) : null;
        vsPrev[m] = prev && !isNew ? r2(cur - (prev.month[m] ?? 0)) : null;
      });
      return {
        point: p, impacts: snap.impacts, monthImpacts: snap.month, overall: snap.overall,
        isNew, raisedPeriodId: p.raised_period_id,
        overallVsInit: initial && !isNew ? r2(snap.overall - initial.overall) : null,
        overallVsPrev: prev && !isNew ? r2(snap.overall - prev.overall) : null,
        vsInit, vsPrev, orgs: M.pointOrgs(id),
        proposalCount: acts.length, executingCount: executing.length,
        plannedEffect: planned, actualEffect: actual,
      };
    };
    /** Other / unidentified variance so Point impacts reconcile to Metric variances.
     *  basis 'ytd' (default) uses YTD impacts; 'month' uses the selected month only (A-01 table). */
    M.otherVariance = (orgId, pid, rows, basis = 'ytd') => {
      const out = {};
      const month = basis === 'month';
      METRICS.forEach((m) => (out[m] = r2((month ? M.varianceMonth : M.varianceYTD)(orgId, pid, m)
        - sum(rows, (r) => (month ? r.monthImpacts[m] : r.impacts[m]) || 0))));
      return out;
    };

    /* ---------- Actions ---------- */
    const actionById = new Map(db.app_action.map((a) => [a.action_id, a]));
    const effIdx = new Map();
    db.app_action_effect_monthly.forEach((e) => {
      const k = e.action_id + '|' + e.metric_id;
      if (!effIdx.has(k)) effIdx.set(k, []);
      effIdx.get(k).push(e);
    });
    M.action = (id) => actionById.get(id);
    M.actionsForPoint = (pointId) => {
      const p = pointById.get(pointId);
      const ids = p.parent_point_id ? [pointId] : M.pointChildren(pointId).map((c) => c.point_id);
      return db.app_action.filter((a) => ids.includes(a.point_id));
    };
    M.actionTargets = (id) => db.app_action_target_metric.filter((t) => t.action_id === id).map((t) => t.metric_id);
    M.isOnBoard = (a, pid) => a.decision_state === 'ADOPTED' && a.adopted_period_id && a.adopted_period_id <= pid;
    M.effectRows = (id, metric) => (effIdx.get(id + '|' + metric) || []).slice().sort((a, b) => a.period_id - b.period_id);

    /** Plan / actual / outlook totals for one Action and Metric, as of a closed period. */
    M.actionTotals = (id, pid, metric) => {
      const fy = periodById.get(pid).fiscal_year;
      const fyP = new Set(M.fyPeriods(fy));
      const rows = M.effectRows(id, metric).filter((r) => fyP.has(r.period_id));
      const planAnnual = sum(rows, (r) => r.planned_effect || 0);
      const planToDate = sum(rows.filter((r) => r.period_id <= pid), (r) => r.planned_effect || 0);
      const actualToDate = sum(rows.filter((r) => r.period_id <= pid), (r) => r.actual_effect || 0);
      const outlookFY = sum(rows, (r) => (r.period_id <= pid ? r.actual_effect || 0 : (r.outlook_effect ?? r.actual_effect ?? 0)));
      const prevPid = M.prevPeriod(pid);
      const actualPrev = prevPid ? sum(rows.filter((r) => r.period_id <= prevPid), (r) => r.actual_effect || 0) : 0;
      return {
        planAnnual, planToDate, actualToDate, outlookFY,
        remaining: r2(outlookFY - actualToDate),
        momActual: r2(actualToDate - actualPrev),
        outlookVsPlan: r2(outlookFY - planAnnual),
        progressPct: planAnnual ? Math.round((actualToDate / planAnnual) * 100) : 0,
      };
    };
    /**
     * Calculated progress (A-03): measured actual OP effect to date ÷ planned OP effect for the whole Action term.
     * Nobody types progress; it follows the measured effect, so it moves only when the measurement job writes new
     * actuals. Returns every input so A-03 can show where the number comes from. Never below 0; may exceed 100.
     */
    M.progressCalc = (id, pid) => {
      const a = actionById.get(id);
      const rows = M.effectRows(id, 'OP');
      const planTerm = r2(sum(rows, (r) => r.planned_effect || 0));
      const closed = rows.filter((r) => r.period_id <= pid);
      const planToDate = r2(sum(closed, (r) => r.planned_effect || 0));
      const actualToDate = r2(sum(closed, (r) => r.actual_effect || 0));
      const pct = planTerm ? Math.max(0, Math.round((actualToDate / planTerm) * 100)) : 0;
      const term = db.dim_fiscal_period.map((p) => p.period_id).filter((p) => p >= a.start_period_id && p <= a.end_period_id);
      return {
        pct, planTerm, planToDate, actualToDate,
        paceToDate: planToDate ? Math.round((actualToDate / planToDate) * 100) : null,
        monthsTotal: term.length, monthsElapsed: term.filter((p) => p <= pid).length,
        expected: M.expectedProgress(a, pid),
        months: rows.map((r) => ({ period_id: r.period_id, plan: r.planned_effect || 0, actual: r.period_id <= pid ? (r.actual_effect ?? null) : null, closed: r.period_id <= pid })),
      };
    };
    M.progressPct = (id, pid) => M.progressCalc(id, pid).pct;
    /** Latest AI assessment row up to pid (AI status, comment); progress_pct is replaced by the calculated value. */
    /**
     * Status from the pace against plan, not the full-year figure: measured actual to date ÷ planned effect to date.
     * ≥100% (with some actual) EFFECTIVE · ≥90% ON_TRACK · ≥70% DELAYED · below AT_RISK. COMPLETED when the Action is
     * completed; NOT_STARTED before its first month; nothing planned yet → EFFECTIVE if any actual, else ON_TRACK.
     */
    M.STATUS_RULE = { effective: 1, onTrack: 0.9, delayed: 0.7 };
    M.actionStatus = (id, pid) => {
      const a = actionById.get(id);
      if (a.execution_state === 'COMPLETED') return 'COMPLETED';
      if (a.start_period_id > pid) return 'NOT_STARTED';
      const c = M.progressCalc(id, pid);
      if (c.planToDate <= 0) return c.actualToDate > 0 ? 'EFFECTIVE' : 'ON_TRACK';
      const r = c.actualToDate / c.planToDate;
      if (r >= M.STATUS_RULE.effective && c.actualToDate > 0) return 'EFFECTIVE';
      if (r >= M.STATUS_RULE.onTrack) return 'ON_TRACK';
      if (r >= M.STATUS_RULE.delayed) return 'DELAYED';
      return 'AT_RISK';
    };
    /**
     * Progress and status of an adopted Action as of pid. Both are calculated (progress_pct, ai_status); the latest
     * stored AI assessment row only contributes its comment (the AI's explanation) and who/when.
     */
    M.actionProgress = (id, pid) => {
      const row = db.app_action_progress
        .filter((p) => p.action_id === id && p.period_id <= pid)
        .sort((a, b) => b.period_id - a.period_id)[0];
      const a = actionById.get(id);
      if (!row && !(a && a.decision_state === 'ADOPTED')) return null;
      return { action_id: id, period_id: pid, comment_id: null, ...(row || {}), progress_pct: M.progressPct(id, pid), ai_status: M.actionStatus(id, pid) };
    };
    M.actionExclusions = (id) => db.app_action_factor_exclusion.filter((x) => x.action_id === id);
    M.boardActions = (orgId, pid, includeHistory) => db.app_action.filter((a) => {
      if (!inScope(a.owner_org_id, orgId) || !M.isOnBoard(a, pid)) return false;
      if (includeHistory) return true;
      return !['COMPLETED', 'STOPPED'].includes(a.execution_state);
    });
    M.actionDecisions = (id) => db.app_action_decision.filter((d) => d.action_id === id)
      .sort((a, b) => String(a.decided_at).localeCompare(String(b.decided_at)));

    /** Monthly effect for A-04: closed months (≤ pid) show measured actual, later months the outlook. */
    M.actionMonthly = (id, metric, pid) => {
      const fy = periodById.get(pid).fiscal_year;
      const rows = new Map(M.effectRows(id, metric).map((r) => [r.period_id, r]));
      return M.fyPeriods(fy).map((p) => {
        const r = rows.get(p);
        if (!r) return { period_id: p, plan: 0, value: null, isActual: p <= pid };
        const isActual = p <= pid;
        return { period_id: p, plan: r.planned_effect || 0, isActual, value: isActual ? (r.actual_effect ?? null) : (r.outlook_effect ?? r.actual_effect ?? null) };
      });
    };
    M.actionMeasurement = (id) => db.app_action_measurement.find((x) => x.action_id === id) || null;
    /**
     * A-05 effect graph: the measured figure itself (revenue of the scope, material cost, expense) by month of the
     * Action term. without = measurement baseline level; plan / actual / outlook = level ± effect, so the gap to
     * "without" is the Action effect. Cost figures (COGS) fall when the GP effect is positive.
     */
    M.actionFigure = (id, pid) => {
      const a = actionById.get(id);
      const meas = M.actionMeasurement(id);
      const level = meas && meas.baseline_value !== null && meas.baseline_value !== undefined ? meas.baseline_value : 0;
      const metric = a.effect_kind === 'COGS' ? 'GP' : a.effect_kind;
      const sign = a.effect_kind === 'COGS' ? -1 : 1;
      const rows = M.effectRows(id, metric);
      return rows.map((r) => ({
        period_id: r.period_id,
        without: level,
        plan: r2(level + sign * (r.planned_effect || 0)),
        actual: r.period_id <= pid && r.actual_effect !== null ? r2(level + sign * r.actual_effect) : null,
        outlook: r.period_id > pid ? r2(level + sign * (r.outlook_effect ?? r.actual_effect ?? 0)) : null,
      }));
    };
    /** A-03 count bucket from the calculated status: IN_PROGRESS / EFFECTIVE / DELAYED (incl. at risk) / COMPLETED. */
    M.actionBucket = (a, pid) => {
      const st = M.actionStatus(a.action_id, pid);
      if (st === 'COMPLETED') return 'COMPLETED';
      if (st === 'EFFECTIVE') return 'EFFECTIVE';
      if (st === 'DELAYED' || st === 'AT_RISK') return 'DELAYED';
      return 'IN_PROGRESS';
    };
    /** Share of the Action term elapsed at the end of pid (0–100). */
    M.expectedProgress = (a, pid) => {
      const term = db.dim_fiscal_period.map((p) => p.period_id).filter((p) => p >= a.start_period_id && p <= a.end_period_id);
      if (!term.length) return 0;
      return Math.round((term.filter((p) => p <= pid).length / term.length) * 100);
    };
    /** Unread messages in an Action thread for a user (app_chat_read.last_read_message_id). */
    M.chatUnread = (actionId, userId) => {
      const th = db.app_chat_thread.find((x) => x.action_id === actionId);
      if (!th) return null;
      const msgs = db.app_chat_message.filter((x) => x.thread_id === th.thread_id).sort((a, b) => String(a.sent_at).localeCompare(String(b.sent_at)));
      const rd = db.app_chat_read.find((x) => x.thread_id === th.thread_id && x.user_id === userId);
      const i = rd ? msgs.findIndex((x) => x.message_id === rd.last_read_message_id) : -1;
      return { total: msgs.length, unread: msgs.slice(i + 1).filter((x) => x.author_id !== userId).length }; // own posts never count as unread
    };

    /* ---------- Individual Factors ---------- */
    M.factor = (id) => db.app_factor.find((f) => f.factor_id === id);
    M.factorType = (cat) => (db.dim_factor_type || []).find((x) => x.category === cat) || { category: cat, input_mode: 'AMOUNT', driver_id: null };
    M.factorTypes = () => (db.dim_factor_type || []).slice().sort((a, b) => a.sort_order - b.sort_order);
    M.driver = (id) => (db.dim_forecast_driver || []).find((d) => d.driver_id === id);
    M.factorOrgs = (id) => db.app_factor_org.filter((o) => o.factor_id === id).map((o) => o.org_id);
    M.factorsFor = (orgId, pid) => {
      const fy = periodById.get(pid).fiscal_year;
      const fyP = M.fyPeriods(fy);
      return db.app_factor.filter((f) => !f.is_deleted
        && f.registered_period_id <= pid
        && f.start_period_id <= fyP[11] && f.end_period_id >= fyP[0]
        && db.app_factor_org.some((o) => o.factor_id === f.factor_id && inScope(o.org_id, orgId)));
    };
    M.factorAmount = (factorId, orgId, metric, periods) => sum(
      db.app_factor_amount.filter((a) => a.factor_id === factorId && a.metric_id === metric
        && inScope(a.org_id, orgId) && (!periods || periods.includes(a.period_id))),
      (a) => a.amount);

    /* ---------- ML forecast run (notebook output) ---------- */
    /** Latest model run made from the given closed month (null if the notebook has not run for it). */
    M.modelRun = (pid) => (db.ml_model_run || []).filter((r) => r.as_of_period_id === pid)
      .sort((a, b) => String(b.run_at).localeCompare(String(a.run_at)))[0] || null;
    /** Sensitivity of a leaf org to a driver: { REV, GP, SGA, OP } JPY M per +1 unit per month. */
    M.sensitivity = (orgId, driverId, runId) => {
      const rows = (db.ml_driver_sensitivity || []).filter((s) => s.org_id === orgId && s.driver_id === driverId && (!runId || s.forecast_run_id === runId));
      if (!rows.length) return null;
      const out = { rank: rows[0].importance_rank, significance: rows[0].significance, typicalOp: rows[0].typical_fy_op_impact };
      rows.forEach((r) => (out[r.metric_id] = r.impact_per_unit_month));
      return out;
    };
    /** Drivers ranked by importance for a scope (leaf orgs aggregated by typical FY OP impact). */
    M.keyDrivers = (orgId, runId) => {
      const leaves = new Set(leafOrgs(orgId));
      const by = new Map();
      (db.ml_driver_sensitivity || []).filter((s) => leaves.has(s.org_id) && s.metric_id === 'OP' && (!runId || s.forecast_run_id === runId)).forEach((s) => {
        const cur = by.get(s.driver_id) || { driver_id: s.driver_id, opPerUnit: 0, typicalOp: 0, orgs: [] };
        cur.opPerUnit = Math.round((cur.opPerUnit + s.impact_per_unit_month) * 10000) / 10000;
        cur.typicalOp = r2(cur.typicalOp + s.typical_fy_op_impact);
        cur.orgs.push(s.org_id);
        by.set(s.driver_id, cur);
      });
      return [...by.values()].sort((a, b) => b.typicalOp - a.typicalOp);
    };
    /** Monthly P&L amounts for a driver change in one leaf org: [{period_id, REV, GP, SGA, OP}] (OP = GP − SG&A). */
    M.driverAmounts = (orgId, driverId, delta, periods, runId) => {
      const k = M.sensitivity(orgId, driverId, runId);
      if (!k) return null;
      return periods.map((p) => {
        const row = { period_id: p };
        ['REV', 'GP', 'SGA'].forEach((mt) => { if (k[mt] !== undefined) row[mt] = r2(delta * k[mt]); });
        row.OP = r2((row.GP || 0) - (row.SGA || 0));
        return row;
      });
    };
    /** 80% range of the no-Action forecast (FY), summed over leaf orgs. */
    M.baselineRange = (orgId, metric, runId) => {
      const leaves = new Set(leafOrgs(orgId));
      const rows = (db.ml_forecast_range || []).filter((r) => leaves.has(r.org_id) && r.metric_id === metric && (!runId || r.forecast_run_id === runId));
      return rows.length ? { low: sum(rows, (r) => r.low), high: sum(rows, (r) => r.high) } : null;
    };

    /* ---------- Forecast ---------- */
    function baselineValue(orgId, periods, metric) {
      const leaves = new Set(leafOrgs(orgId));
      const ps = new Set(periods);
      let s = 0;
      for (const b of db.fact_baseline_forecast) {
        if (!leaves.has(b.org_id) || !ps.has(b.period_id)) continue;
        const sg = M.accountSign(b.account_id, metric);
        if (sg) s += b.amount * sg;
      }
      return r2(s);
    }
    M.baselineValue = baselineValue;
    M.defaultFactorSelection = (orgId, pid) => {
      const sel = {};
      M.factorsFor(orgId, pid).forEach((f) => (sel[f.factor_id] = f.default_included));
      return sel;
    };
    /** Adopted Actions that count in the Forecast (option 2). Stopped Actions keep only what they realized. */
    M.forecastActions = (orgId, pid) => M.boardActions(orgId, pid, true);
    /** Action contribution for one month: measured actual (closed) or outlook (open). */
    const actionMonth = (a, metric, p, pid) => {
      const r = M.effectRows(a.action_id, metric).find((x) => x.period_id === p);
      if (!r) return 0;
      if (p <= pid || a.execution_state === 'STOPPED') return p <= pid ? r.actual_effect || 0 : 0;
      return r.outlook_effect ?? r.actual_effect ?? 0;
    };
    /**
     * Live (unconfirmed) Forecast for a leaf organization — the three options:
     *   ① baseline (no Actions, ML) · ② + adopted Actions · ③ + included Individual Factors = landing.
     */
    M.forecastLive = (orgId, pid, metric, selection) => {
      const fy = periodById.get(pid).fiscal_year;
      const fyP = M.fyPeriods(fy);
      const sel = selection || M.defaultFactorSelection(orgId, pid);
      const budget = M.budgetAnnual(orgId, fy, metric);
      const baseline = baselineValue(orgId, fyP, metric);
      const actions = M.forecastActions(orgId, pid);
      const action = sum(actions, (a) => sum(fyP, (p) => actionMonth(a, metric, p, pid)));
      const factors = M.factorsFor(orgId, pid).filter((f) => sel[f.factor_id]);
      const factor = sum(factors, (f) => M.factorAmount(f.factor_id, orgId, metric, fyP));
      const withActions = r2(baseline + action);
      const landing = r2(withActions + factor);
      return { metric, budget, baseline, action, factor, withActions, landing, variance: r2(landing - budget), actionCount: actions.length, factorCount: factors.length };
    };
    /** Monthly series: closed months = actual; open months = the three option layers. */
    M.forecastMonthlyLive = (orgId, pid, metric, selection) => {
      const fy = periodById.get(pid).fiscal_year;
      const sel = selection || M.defaultFactorSelection(orgId, pid);
      const actions = M.forecastActions(orgId, pid);
      const factors = M.factorsFor(orgId, pid).filter((f) => sel[f.factor_id]);
      return M.fyPeriods(fy).map((p) => {
        const budget = factValue('BUD', [p], orgId, metric);
        if (p <= pid) return { period_id: p, actual: factValue('ACT', [p], orgId, metric), forecast: null, baseline: null, withActions: null, budget };
        const base = baselineValue(orgId, [p], metric);
        const act = sum(actions, (a) => actionMonth(a, metric, p, pid));
        const fac = sum(factors, (f) => M.factorAmount(f.factor_id, orgId, metric, [p]));
        return { period_id: p, actual: null, baseline: base, withActions: r2(base + act), forecast: r2(base + act + fac), action: act, factor: fac, budget };
      });
    };
    M.versionsFor = (orgId) => db.app_forecast_version.filter((v) => v.org_id === orgId)
      .sort((a, b) => b.version_no - a.version_no);
    M.version = (vid) => db.app_forecast_version.find((v) => v.forecast_version_id === vid) || null;
    M.latestVersion = (orgId, pid) => M.versionsFor(orgId).find((v) => v.as_of_period_id <= pid) || null;
    M.versionLine = (vid, metric) => db.app_forecast_version_line.find((l) => l.forecast_version_id === vid && l.metric_id === metric);
    /** Frozen figures of one confirmed version, in the same shape as forecastLive. */
    M.versionFigures = (vid, metric) => {
      const l = M.versionLine(vid, metric);
      if (!l) return null;
      const withActions = r2(l.baseline_no_action + l.action_contribution);
      return { metric, budget: l.budget_annual, baseline: l.baseline_no_action, action: l.action_contribution, factor: l.factor_contribution,
        withActions, landing: l.landing, variance: r2(l.landing - l.budget_annual) };
    };
    M.versionMonthly = (vids, metric, fy) => M.fyPeriods(fy).map((p) => {
      const rows = db.app_forecast_version_monthly.filter((m) => vids.includes(m.forecast_version_id) && m.metric_id === metric && m.period_id === p);
      const pick = (k) => (rows.length && rows.some((r) => r[k] !== null && r[k] !== undefined) ? sum(rows, (r) => r[k] || 0) : null);
      return { period_id: p, actual: pick('actual'), forecast: pick('forecast'), baseline: pick('baseline'), withActions: pick('with_actions'), budget: pick('budget') };
    });
    /** Company / division Forecast = Σ latest confirmed versions of leaf organizations (read-only). */
    M.forecastRollup = (orgId, pid, metric) => {
      const parts = leafOrgs(orgId).map((l) => ({ org_id: l, version: M.latestVersion(l, pid) }));
      const lines = parts.filter((x) => x.version).map((x) => M.versionLine(x.version.forecast_version_id, metric));
      const f = (k) => sum(lines, (l) => l[k]);
      const landing = f('landing');
      const budget = f('budget_annual');
      const baseline = f('baseline_no_action'), action = f('action_contribution');
      return {
        metric, budget, baseline, action, withActions: r2(baseline + action),
        factor: f('factor_contribution'), landing, variance: r2(landing - budget),
        parts, missing: parts.filter((x) => !x.version).map((x) => x.org_id),
      };
    };
    M.forecastMonthlyRollup = (orgId, pid, metric) => {
      const fy = periodById.get(pid).fiscal_year;
      const vids = leafOrgs(orgId).map((l) => M.latestVersion(l, pid)).filter(Boolean).map((v) => v.forecast_version_id);
      return M.versionMonthly(vids, metric, fy);
    };

    /* ---------- BI cube (B-01 BI Analysis / B-02 Reporting) ---------- */
    /* One query function over the same facts as every other screen, so B-01 / B-02 agree with A-01 and F-01.
     * Dimensions follow README §5.1; `period` is the month, `org` the department (leaf organization). */
    const custById = new Map(db.dim_customer.map((c) => [c.customer_id, c]));
    const prodById = new Map(db.dim_product.map((p) => [p.product_id, p]));
    const acctById = new Map(db.dim_account.map((a) => [a.account_id, a]));
    const naIf = (v) => (v === undefined || v === null || v === '-' ? 'NA' : v);
    const BI_DIMS = {
      division: (f) => orgById.get(f.org_id).parent_org_id,
      org: (f) => f.org_id,
      quarter: (f, pid) => periodById.get(pid).fiscal_quarter,
      period: (f, pid) => pid,
      region: (f) => naIf((custById.get(f.customer_id) || {}).region),
      customer: (f) => f.customer_id,
      product_category: (f) => naIf((prodById.get(f.product_id) || {}).product_category),
      product: (f) => f.product_id,
      account_class: (f) => acctById.get(f.account_id).account_class,
      account: (f) => f.account_id,
    };
    /** Dimensions the confirmed Forecast exists for (organization × month × Metric only). */
    const FCST_DIMS = new Set(['division', 'org', 'quarter', 'period', 'scenario']);
    M.BI_DIM_KEYS = [...Object.keys(BI_DIMS), 'scenario'];
    M.BI_MEASURES = ['REV', 'COGS', 'GP', 'SGA', 'OP'];
    M.BI_SCENARIOS = ['ACT', 'BUD', 'PY', 'FCST'];
    M.customer = (id) => custById.get(id);
    M.product = (id) => prodById.get(id);
    M.account = (id) => acctById.get(id);
    /** Cost of sales (COGS) is not one of the four Metrics; it is derived as Revenue − Gross profit. */
    M.biSign = (acct, measure) => (measure === 'COGS' ? M.accountSign(acct, 'REV') - M.accountSign(acct, 'GP') : M.accountSign(acct, measure));
    M.biApplicable = (orgId, measure) => M.isApplicable(orgId, measure === 'COGS' ? 'GP' : measure);
    M.biFavorable = (measure, v) => (measure === 'COGS' ? v < 0 : M.isFavorable(measure, v));
    M.fcstSupports = (dims) => dims.every((d) => FCST_DIMS.has(d));
    /**
     * Σ measure grouped by dimensions.
     *   scenarios: ACT / BUD (fact_financial), PY (actual of the same months one year earlier),
     *              FCST (latest confirmed Forecast version of each department as of `asOf`:
     *              closed months = actual, open months = landing forecast → equals F-01).
     *   filters:   { dimension: member } (all must match).
     * Returns { rows: [{ key: [member per groupBy], value }], fcstUnsupported, missing: [org without version] }.
     */
    M.biQuery = ({ orgId, periods, measure, scenarios = ['ACT'], groupBy = [], filters = {}, asOf }) => {
      const leaves = leafOrgs(orgId);
      const leafSet = new Set(leaves);
      const acc = new Map();
      const fEntries = Object.entries(filters);
      const dimVal = (d, f, pid, sc) => (d === 'scenario' ? sc : BI_DIMS[d](f, pid));
      const add = (f, pid, sc, v) => {
        for (const [d, want] of fEntries) if (String(dimVal(d, f, pid, sc)) !== String(want)) return;
        const key = groupBy.map((d) => dimVal(d, f, pid, sc));
        const k = key.join('\u0001');
        const cur = acc.get(k);
        if (cur) cur.value += v; else acc.set(k, { key, value: v });
      };
      const usedDims = [...groupBy, ...fEntries.map(([d]) => d)];
      const out = { rows: [], fcstUnsupported: false, missing: [] };
      for (const sc of scenarios) {
        if (sc === 'FCST') {
          if (!M.fcstSupports(usedDims)) { out.fcstUnsupported = true; continue; }
          const metrics = measure === 'COGS' ? [['REV', 1], ['GP', -1]] : [[measure, 1]];
          const ps = new Set(periods);
          for (const leaf of leaves) {
            const v = M.latestVersion(leaf, asOf);
            if (!v) { out.missing.push(leaf); continue; }
            for (const row of db.app_forecast_version_monthly) {
              if (row.forecast_version_id !== v.forecast_version_id || !ps.has(row.period_id)) continue;
              const mt = metrics.find((x) => x[0] === row.metric_id);
              if (!mt) continue;
              const val = row.actual ?? row.forecast;
              if (val === null || val === undefined) continue;
              add({ org_id: leaf }, row.period_id, sc, val * mt[1]);
            }
          }
          continue;
        }
        const src = sc === 'PY' ? 'ACT' : sc;
        const shift = sc === 'PY' ? 100 : 0; // period_id is YYYYMM → same month of the prior year
        for (const p of periods) {
          for (const f of factIdx.get(src + '|' + (p - shift)) || []) {
            if (!leafSet.has(f.org_id)) continue;
            const sg = M.biSign(f.account_id, measure);
            if (sg) add(f, p, sc, f.amount * sg);
          }
        }
      }
      out.rows = [...acc.values()].map((x) => ({ key: x.key, value: r2(x.value) }));
      return out;
    };
    /** Single value of the cube (no grouping); null when no fact contributed. */
    M.biValue = (orgId, periods, measure, scenario, filters, asOf) => {
      const q = M.biQuery({ orgId, periods, measure, scenarios: [scenario], filters: filters || {}, asOf });
      return q.rows.length ? q.rows[0].value : null;
    };

    /* ---------- AI comments ---------- */
    const textIdx = new Map(db.ai_comment_text.map((t) => [t.comment_id + '|' + t.language_code, t]));
    M.commentText = (commentId, lang) => {
      if (!commentId) return null;
      const t = textIdx.get(commentId + '|' + lang);
      if (t) return { text: t.text, lang, fallback: false };
      const c = db.ai_comment.find((x) => x.comment_id === commentId);
      const base = c && textIdx.get(commentId + '|' + c.base_language);
      return base ? { text: base.text, lang: c.base_language, fallback: true } : null;
    };
    M.findComment = (type, entityId, pid, orgId) => {
      const list = db.ai_comment.filter((c) => c.is_current && c.comment_type === type
        && (entityId === undefined || c.entity_id === entityId)
        && (pid === undefined || c.as_of_period_id <= pid)
        && (orgId === undefined || c.org_id === orgId));
      return list.sort((a, b) => b.as_of_period_id - a.as_of_period_id)[0] || null;
    };

    return M;
  }

  root.Measures = { build, METRICS, r2 };
})(typeof window !== 'undefined' ? window : globalThis);
