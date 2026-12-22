/* C-01 AI chat — right panel on every screen (concept slides 7 and 36).
 * The AI answers about the current screen's period, organization and data, and about data related to it
 * (accounts and formula, breakdowns, budget / prior year, Insights, Actions, Factors, Forecast).
 * It reads data only through the read-only tools below (the mockup's stand-in for DAX queries on the
 * semantic model as the signed-in user): every figure comes from a tool, the app draws the charts and
 * lists the sources. No writes; answers can carry [Open …] buttons. Provider / model / key are shared with C-03. */
(function () {
  'use strict';
  const A = window.App;
  const C = () => A.Chat;
  const t = (...x) => A.t(...x);
  const METRICS = ['REV', 'GP', 'SGA', 'OP'];
  const MEASURES = ['REV', 'COGS', 'GP', 'SGA', 'OP'];
  const DIMS = ['org', 'division', 'customer', 'region', 'product', 'product_category', 'account', 'account_class', 'period', 'quarter'];
  const SCENARIOS = ['ACT', 'BUD', 'PY', 'FCST'];
  const RANGES = ['MONTH', 'YTD', 'FY'];
  const OPENABLE = ['A01', 'A02', 'A03', 'A04', 'A05', 'C03', 'F01', 'B01', 'B02'];
  const MAX_TURNS = 6; // conversation turns sent back to the AI
  const MAX_STEPS = 8; // tool rounds per question

  /* ================================================================ context */
  const ctx = () => {
    const { state, M } = A;
    return { pid: state.periodId, fy: M.period(state.periodId).fiscal_year, orgId: state.orgId, screen: state.screen, params: state.params || {} };
  };
  const scrName = (s) => `${A.SCREEN_ID[s] || s} ${t('scr_' + s)}`;
  function ctxLabel() {
    const c = ctx();
    return `${A.periodLabel(c.pid)} | ${A.orgName(c.orgId)} | ${scrName(c.screen)}`;
  }
  const ytdRange = (pid) => { const ps = A.M.ytdPeriods(pid); return `${A.periodLabel(ps[0])} – ${A.periodLabel(ps[ps.length - 1])}`; };
  /** Tools run in English (names, labels) so the AI gets one consistent data language; it answers in the viewer's. */
  function inEnglish(fn) {
    const prev = I18N.get();
    I18N.set('en');
    try { return fn(); } finally { I18N.set(prev); }
  }
  const actionOk = (a) => a && A.M.inScope(a.owner_org_id, A.state.orgId);
  const pointOk = (p) => p && (A.M.pointOrgs(p.point_id).some((o) => A.M.inScope(o, A.state.orgId)) || A.M.inScope(p.org_id, A.state.orgId));

  /* ================================================================== tools */
  const S = (type, extra = {}) => ({ type, ...extra });
  const TOOLS = [
    { name: 'get_screen_context', description: 'What the user is looking at: screen, period (fiscal month, YTD range), organization (and its departments), the Insight or Action in focus, and the Metric selection on A-03/A-04. Call this first when the question refers to "this", "here" or the screen.',
      input_schema: { type: 'object', properties: {}, required: [] } },
    { name: 'get_kpis', description: 'Revenue, gross profit, SG&A and operating profit of the selected organization: month and YTD actual vs budget with variance, full-year budget, prior-year YTD and whether each Metric applies to the organization (A-01).',
      input_schema: { type: 'object', properties: {}, required: [] } },
    { name: 'get_metric_definition', description: 'How a Metric is calculated: formula, the accounts that make it up (with sign), favorable direction, and which departments it applies to. Use for "how is SG&A calculated", "what is included in".',
      input_schema: { type: 'object', properties: { metric: S('string', { enum: MEASURES, description: 'REV, COGS (cost of sales), GP, SGA or OP' }) }, required: ['metric'] } },
    { name: 'query_financials', description: 'Financial figures of the selected organization from the BI model (same data as B-01): one measure for scenarios ACT (actual), BUD (budget), PY (prior year), FCST (latest confirmed forecast), grouped by up to two dimensions, with optional filters. Returns rows with each scenario, the ACT−BUD variance and share of total, sorted by the size of the variance (or value). Set chart=true to show a chart to the user for a breakdown or monthly trend.',
      input_schema: { type: 'object', properties: {
        measure: S('string', { enum: MEASURES }),
        scenarios: S('array', { items: { type: 'string', enum: SCENARIOS }, description: 'Default ["ACT","BUD"]' }),
        group_by: S('array', { items: { type: 'string', enum: DIMS }, description: 'Up to two dimensions; org = department, period = month' }),
        filters: S('object', { description: 'Dimension → member id, e.g. {"customer":"C02"} or {"account":"6210"}', additionalProperties: { type: 'string' } }),
        range: S('string', { enum: RANGES, description: 'MONTH = the selected month, YTD (default) = fiscal year to date, FY = full fiscal year (actuals exist only for closed months)' }),
        top: S('integer', { description: 'Rows to return (default 10, max 20); the rest is summed as Other' }),
        chart: S('boolean', { description: 'Show a chart of the result in the chat' }),
      }, required: ['measure'] } },
    { name: 'get_points', description: 'Insights (issues / opportunities the AI found) for the selected organization and month: impact on each Metric YTD and this month, annual operating-profit impact, change vs last month, proposals and executing Actions, plus variance not explained by Insights. With point_id: details, causes with evidence and the Actions under it.',
      input_schema: { type: 'object', properties: { point_id: S('string', { description: 'e.g. IS-001 or IS-001-SL' }) }, required: [] } },
    { name: 'get_actions', description: 'Actions of the selected organization: decision and execution state, progress (calculated: measured actual effect to date ÷ planned effect for the whole term) vs share of the term elapsed, AI status, effect plan / actual to date / year-end outlook for a Metric. With action_id: all target Metrics, monthly effect, measurement method, latest AI assessment, excluded Factors and decision history (A-03 / A-05).',
      input_schema: { type: 'object', properties: { action_id: S('string'), metric: S('string', { enum: METRICS, description: 'Default OP' }) }, required: [] } },
    { name: 'get_forecast', description: 'Year-end Forecast (F-01) of the selected organization for a Metric: budget, ML forecast without Actions, adopted Action contribution, Individual Factors, landing and variance to budget; for a division or the company the sum of the departments\' latest confirmed versions with each department\'s landing.',
      input_schema: { type: 'object', properties: { metric: S('string', { enum: METRICS, description: 'Default OP' }) }, required: [] } },
    { name: 'what_if_stop_action', description: 'Recalculates the year-end landing if an adopted Action stopped now (same rule as F-01: a stopped Action keeps the effect already realized and loses its open-month outlook). The app calculates; quote the result.',
      input_schema: { type: 'object', properties: { action_id: S('string'), metric: S('string', { enum: METRICS, description: 'Default OP' }) }, required: ['action_id'] } },
    { name: 'get_company_documents', description: 'Company documents the user\'s organization keeps in SharePoint (for example the Company Mission: mission, vision, full-year targets, strategic priorities, KPI targets, risks, roadmap). Returns the list of documents with their slides or pages, and the excerpts that best match the query (title, text, speaker notes). Use for questions about company goals, strategy, plans, policies or targets that are not in the financial data, and to compare actual results with a document\'s targets.',
      input_schema: { type: 'object', properties: { query: S('string', { description: 'Key words to look for, in the language of the documents (mostly English), e.g. "operating profit target FY2027" or "Southeast Asia priority"' }), file_name: S('string', { description: 'Optional: only this document (part of the file name is enough)' }) }, required: [] } },
    { name: 'get_teams_messages', description: 'Messages people wrote in Microsoft Teams chats and channels that were loaded into Fabric: explanations of causes, delays and decisions, and updates on customers, suppliers and Actions. Returns the matching messages (chat, sender, time in UTC, text, attachment names) and the list of chats. Deleted messages are never returned; edited messages come in their latest version. Use when people may have explained something the financial data cannot show (why a customer ordered less, whether a saving is permanent, what was agreed).',
      input_schema: { type: 'object', properties: {
        query: S('string', { description: 'A few short key words separated by spaces, in the language people wrote (Thai, English or Japanese), e.g. "Customer F PO" or "SPCC ราคา"' }),
        chat: S('string', { description: 'Optional: only chats whose name or members contain this' }),
        sender: S('string', { description: 'Optional: only messages from this person (part of the name)' }),
        since: S('string', { description: 'Optional: first day, YYYY-MM-DD' }),
        until: S('string', { description: 'Optional: last day, YYYY-MM-DD' }),
      }, required: [] } },
    { name: 'open_screen', description: 'Add a button under your answer that opens a screen: A02 needs a point_id, A05 / C03 an action_id. Use when the user should look at or act on something (the chat itself cannot change data).',
      input_schema: { type: 'object', properties: { screen: S('string', { enum: OPENABLE }), id: S('string', { description: 'point_id for A02, action_id for A05 / C03' }) }, required: ['screen'] } },
  ].map((x) => ({ ...x, eager_input_streaming: true }));

  /** Minimal JSON-schema check (eager input streaming: the API does not validate tool input). */
  function validate(tool, input) {
    const sch = tool.input_schema;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input must be an object';
    for (const k of sch.required || []) if (input[k] === undefined) return `missing ${k}`;
    for (const [k, v] of Object.entries(input)) {
      const p = sch.properties[k];
      if (!p) return `unknown field ${k}`;
      if (p.type === 'string' && typeof v !== 'string') return `${k} must be a string`;
      if (p.type === 'integer' && !Number.isInteger(v)) return `${k} must be an integer`;
      if (p.type === 'boolean' && typeof v !== 'boolean') return `${k} must be true/false`;
      if (p.type === 'array' && (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || (p.items.enum && !p.items.enum.includes(x))))) return `${k} must be a list of ${(p.items.enum || ['strings']).join('/')}`;
      if (p.type === 'object' && (typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string'))) return `${k} must map names to strings`;
      if (p.enum && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join(', ')}`;
    }
    return null;
  }

  const label = (dim, id) => {
    const { M } = A;
    if (id === 'Other') return 'Other';
    switch (dim) {
      case 'org': case 'division': return A.orgName(id);
      case 'customer': return (M.customer(id) || {}).customer_name || id;
      case 'product': return (M.product(id) || {}).product_name || id;
      case 'account': return `${id} ${(M.account(id) || {}).account_name || ''}`.trim();
      case 'period': return A.periodLabel(Number(id));
      case 'quarter': return `Q${id}`;
      default: return String(id);
    }
  };
  const src = (screen, range, extra) => ({ screen, range, org: A.state.orgId, extra: extra || '' });

  const RUN = {
    get_screen_context() {
      const { M, state } = A;
      const c = ctx();
      const o = M.org(c.orgId);
      const out = {
        screen: scrName(c.screen), period: A.periodLabel(c.pid), period_id: c.pid, fiscal_year: c.fy, ytd: ytdRange(c.pid),
        latest_closed_month: A.periodLabel(M.latestClosed()),
        organization: { id: o.org_id, name: A.orgName(o.org_id), level: ['company', 'division', 'department'][o.org_level - 1], departments: M.leafOrgs(o.org_id).map((x) => A.orgName(x)) },
        user: A.userName(state.userId), currency: 'JPY million',
      };
      if (c.params.pointId && M.point(c.params.pointId)) out.point_in_focus = { point_id: c.params.pointId, title: A.aiPlain(M.point(c.params.pointId).title_comment_id) };
      if (c.params.actionId && M.action(c.params.actionId)) out.action_in_focus = { action_id: c.params.actionId, name: A.actionNamePlain(M.action(c.params.actionId)) };
      if (['A03', 'A04'].includes(c.screen)) out.metric_selection = A.boardUi.metrics;
      return { data: out, source: src(c.screen, 'CTX') };
    },

    get_kpis() {
      const { M } = A;
      const c = ctx();
      const ytd = M.ytdPeriods(c.pid);
      const rows = METRICS.map((m) => {
        const k = M.kpi(c.orgId, c.pid, m);
        const mA = M.factValue('ACT', [c.pid], c.orgId, m), mB = M.factValue('BUD', [c.pid], c.orgId, m);
        const py = M.biValue(c.orgId, ytd, m, 'PY');
        return { metric: m, name: A.metricName(m), applicable: k.applicable,
          month: { actual: mA, budget: mB, variance: M.r2 ? M.r2(mA - mB) : M.varianceMonth(c.orgId, c.pid, m) },
          ytd: { actual: k.actual, budget: k.budget, variance: k.variance, favorable: k.favorable },
          full_year_budget: M.budgetAnnual(c.orgId, c.fy, m),
          prior_year_ytd: py, vs_prior_year: py === null ? null : Math.round((k.actual - py) * 100) / 100 };
      });
      return { data: { period: A.periodLabel(c.pid), ytd: ytdRange(c.pid), organization: A.orgName(c.orgId), unit: 'JPY million; SG&A is a cost (a negative variance = spent less than budget)', kpis: rows }, source: src('A01', 'YTD') };
    },

    get_metric_definition({ metric }) {
      const { M, db } = A;
      const c = ctx();
      const formula = {
        REV: 'Revenue = sum of revenue accounts',
        COGS: 'Cost of sales = Revenue − Gross profit (derived; not one of the four Metrics)',
        GP: 'Gross profit = Revenue − Cost of sales (revenue accounts minus cost-of-sales accounts)',
        SGA: 'SG&A = sum of selling, general and administrative expense accounts (shown as a positive cost)',
        OP: 'Operating profit = Gross profit − SG&A',
      }[metric];
      const accounts = db.dim_account.slice().sort((a, b) => a.sort_order - b.sort_order)
        .map((a) => ({ account_id: a.account_id, name: a.account_name, class: a.account_class, sign: M.biSign(a.account_id, metric) }))
        .filter((a) => a.sign);
      const fav = metric === 'COGS' || metric === 'SGA' ? 'lower is better' : 'higher is better';
      const applies = M.leafOrgs(c.orgId).map((o) => ({ department: A.orgName(o), applies: M.biApplicable(o, metric) }));
      const ytd = M.ytdPeriods(c.pid);
      const actual = M.biValue(c.orgId, ytd, metric, 'ACT'), budget = M.biValue(c.orgId, ytd, metric, 'BUD');
      return { data: { metric, formula, favorable_direction: fav, accounts, applicability: applies,
        ytd: { actual, budget, variance: actual === null || budget === null ? null : Math.round((actual - budget) * 100) / 100, range: ytdRange(c.pid) },
        related: 'Use query_financials with group_by ["account"] for the YTD amount of each account; get_points / get_actions for Insights and Actions affecting it.' },
        source: src('B01', 'DEF', 'account mapping') };
    },

    query_financials({ measure, scenarios = ['ACT', 'BUD'], group_by = [], filters = {}, range = 'YTD', top = 10, chart = false }) {
      const { M } = A;
      const c = ctx();
      if (group_by.length > 2) return { error: 'group_by takes at most two dimensions' };
      for (const d of Object.keys(filters)) if (!DIMS.includes(d)) return { error: `unknown filter dimension ${d}` };
      const periods = range === 'MONTH' ? [c.pid] : range === 'FY' ? M.fyPeriods(c.fy) : M.ytdPeriods(c.pid);
      const sc = [...new Set(scenarios.length ? scenarios : ['ACT', 'BUD'])];
      const q = M.biQuery({ orgId: c.orgId, periods, measure, scenarios: sc, groupBy: [...group_by, 'scenario'], filters, asOf: c.pid });
      const by = new Map();
      q.rows.forEach((r) => {
        const key = r.key.slice(0, -1);
        const k = key.join('|');
        if (!by.has(k)) by.set(k, { key, values: {} });
        by.get(k).values[r.key[r.key.length - 1]] = r.value;
      });
      const r2 = (v) => Math.round(v * 100) / 100;
      const hasVar = sc.includes('ACT') && sc.includes('BUD');
      let rows = [...by.values()].map((x) => {
        const row = { key: x.key.join(' / '), label: x.key.map((m, i) => label(group_by[i], m)).join(' / ') };
        sc.forEach((s) => { row[s] = x.values[s] ?? 0; });
        if (hasVar) row.variance_vs_budget = r2(row.ACT - row.BUD);
        return row;
      });
      const total = {};
      sc.forEach((s) => { total[s] = r2(rows.reduce((a, r) => a + (r[s] || 0), 0)); });
      if (hasVar) total.variance_vs_budget = r2(total.ACT - total.BUD);
      const lead = sc.includes('ACT') ? 'ACT' : sc[0];
      rows.forEach((r) => { if (total[lead]) r.share_of_total_pct = Math.round((r[lead] / total[lead]) * 1000) / 10; });
      const isTime = group_by.length === 1 && ['period', 'quarter'].includes(group_by[0]);
      if (isTime) rows.sort((a, b) => String(a.key).localeCompare(String(b.key)));
      else rows.sort((a, b) => (hasVar ? Math.abs(b.variance_vs_budget) - Math.abs(a.variance_vs_budget) : Math.abs(b[lead]) - Math.abs(a[lead])));
      const n = Math.min(Math.max(top || 10, 1), 20);
      if (!isTime && rows.length > n) {
        const rest = rows.slice(n);
        const other = { key: 'Other', label: `Other (${rest.length})` };
        sc.forEach((s) => { other[s] = r2(rest.reduce((a, r) => a + (r[s] || 0), 0)); });
        if (hasVar) other.variance_vs_budget = r2(other.ACT - other.BUD);
        rows = [...rows.slice(0, n), other];
      }
      const data = { measure, measure_name: measure === 'COGS' ? 'Cost of sales' : A.metricName(measure), range, periods: range === 'MONTH' ? A.periodLabel(c.pid) : `${A.periodLabel(periods[0])} – ${A.periodLabel(periods[periods.length - 1])}`,
        organization: A.orgName(c.orgId), group_by, filters, scenarios: sc, rows, total, unit: 'JPY million' };
      if (q.fcstUnsupported) data.note = 'FCST exists only by organization and month; it was left out for these dimensions.';
      if (range === 'FY' && sc.includes('ACT')) data.note = (data.note ? data.note + ' ' : '') + `ACT covers closed months only (to ${A.periodLabel(A.M.latestClosed())}).`;
      const out = { data, source: src('B01', range) };
      if (chart && group_by.length === 1 && rows.length) out.chart = { measure, group_by: group_by[0], scenarios: sc, rows, isTime, hasVar };
      return out;
    },

    get_points({ point_id } = {}) {
      const { M, db } = A;
      const c = ctx();
      const rowOut = (r) => ({ point_id: r.point.point_id, title: A.aiPlain(r.point.title_comment_id), type: r.point.point_type, status: r.point.status,
        raised: A.periodLabel(r.raisedPeriodId), departments: r.orgs.map((o) => A.orgName(o)),
        impact_ytd: r.impacts, impact_this_month: r.monthImpacts, annual_op_impact: r.overall, annual_op_impact_vs_last_month: r.overallVsPrev,
        proposals: r.proposalCount, executing_actions: r.executingCount, executing_plan_op: r.plannedEffect, executing_actual_op: r.actualEffect });
      if (point_id) {
        const p = M.point(point_id);
        if (!pointOk(p)) return { error: `${point_id} is not an Insight of ${A.orgName(c.orgId)}` };
        if (!M.pointSnapshot(point_id, c.pid)) return { error: `${point_id} has no figures for ${A.periodLabel(c.pid)}` };
        const r = M.pointRow(point_id, c.pid, c.orgId);
        const ids = [point_id, ...M.pointChildren(point_id).map((x) => x.point_id)];
        const asOf = db.app_point_cause.filter((x) => ids.includes(x.point_id) && x.as_of_period_id <= c.pid).reduce((m, x) => Math.max(m, x.as_of_period_id), 0);
        const causes = db.app_point_cause.filter((x) => ids.includes(x.point_id) && x.as_of_period_id === asOf).sort((a, b) => a.sort_order - b.sort_order)
          .map((x) => ({ text: A.aiPlain(x.comment_id), impact: { revenue: x.impact_rev, gross_profit: x.impact_gp, sga: x.impact_sga, operating_profit: x.impact_op }, quantity: x.quantity_value, unit: x.quantity_unit, evidence: x.evidence_ref }));
        const actions = M.actionsForPoint(point_id).filter(actionOk).map((a) => ({ action_id: a.action_id, name: A.actionNamePlain(a), owner: A.orgName(a.owner_org_id), decision: a.decision_state, execution: a.execution_state }));
        return { data: { ...rowOut(r), indicator_metric: p.indicator_metric_id, causes, actions }, source: src('A02', 'YTD', point_id) };
      }
      const list = M.pointsFor(c.orgId, c.pid);
      const other = M.otherVariance(c.orgId, c.pid, list);
      list.sort((a, b) => Math.abs(b.overall) - Math.abs(a.overall));
      return { data: { period: A.periodLabel(c.pid), organization: A.orgName(c.orgId), points: list.map(rowOut), variance_not_explained_by_points_ytd: other, unit: 'JPY million' }, source: src('A01', 'YTD', 'Insights') };
    },

    get_actions({ action_id, metric = 'OP' } = {}) {
      const { M, db } = A;
      const c = ctx();
      const totals = (id, m) => { const x = M.actionTotals(id, c.pid, m); return { plan_full_year: x.planAnnual, plan_to_date: x.planToDate, actual_to_date: x.actualToDate, outlook_full_year: x.outlookFY, outlook_vs_plan: x.outlookVsPlan }; };
      const base = (a) => {
        const prog = M.actionProgress(a.action_id, c.pid);
        return { action_id: a.action_id, name: A.actionNamePlain(a), point_id: a.point_id, owner: A.orgName(a.owner_org_id), decision: a.decision_state, execution: a.execution_state,
          term: `${A.periodLabel(a.start_period_id)} – ${A.periodLabel(a.end_period_id)}`, progress_pct: M.progressPct(a.action_id, c.pid),
          expected_progress_pct: M.expectedProgress(a, c.pid), ai_status: prog ? prog.ai_status : null, targets: M.actionTargets(a.action_id) };
      };
      if (action_id) {
        const a = M.action(action_id);
        if (!actionOk(a)) return { error: `${action_id} is not an Action of ${A.orgName(c.orgId)}` };
        const tg = M.actionTargets(action_id);
        const mm = tg.includes(metric) ? metric : tg[0];
        const assessed = db.app_action_progress.filter((p) => p.action_id === action_id && p.period_id <= c.pid && p.comment_id).sort((x, y) => y.period_id - x.period_id)[0];
        const meas = M.actionMeasurement(action_id);
        return { data: { ...base(a), description: A.aiPlain(a.description_comment_id) || a.description || null,
          effect: Object.fromEntries(tg.map((m) => [m, totals(action_id, m)])),
          monthly: { metric: mm, months: M.actionMonthly(action_id, mm, c.pid).map((r) => ({ month: A.periodLabel(r.period_id), plan: r.plan, [r.isActual ? 'actual' : 'outlook']: r.value })) },
          measurement: meas ? { baseline: meas.baseline_method, formula: meas.formula } : null,
          latest_ai_assessment: assessed ? { month: A.periodLabel(assessed.period_id), text: A.aiPlain(assessed.comment_id) } : null,
          excluded_factors: [...new Set(M.actionExclusions(action_id).map((x) => x.factor_id))],
          decisions: M.actionDecisions(action_id).map((d) => ({ decision: d.decision, by: A.userName(d.decided_by), at: String(d.decided_at).slice(0, 10), reason: d.reason || null })),
          unit: 'JPY million' }, source: src('A05', 'YTD', action_id) };
      }
      const board = M.boardActions(c.orgId, c.pid, true).map((a) => ({ ...base(a), effect: M.actionTargets(a.action_id).includes(metric) ? totals(a.action_id, metric) : 'not a target Metric' }));
      const proposals = db.app_action.filter((a) => actionOk(a) && ['PROPOSED', 'ON_HOLD'].includes(a.decision_state)).map((a) => ({ action_id: a.action_id, name: A.actionNamePlain(a), point_id: a.point_id, decision: a.decision_state }));
      return { data: { period: A.periodLabel(c.pid), organization: A.orgName(c.orgId), metric, adopted_actions: board, proposals_not_adopted: proposals, unit: 'JPY million' }, source: src('A03', 'YTD') };
    },

    get_forecast({ metric = 'OP' } = {}) {
      const { M } = A;
      const c = ctx();
      const leaf = M.org(c.orgId).is_leaf;
      const shape = (f) => f && { budget: f.budget, forecast_without_actions: f.baseline, adopted_actions: f.action, individual_factors: f.factor, with_actions: f.withActions, landing: f.landing, landing_vs_budget: f.variance };
      if (!leaf) {
        const roll = M.forecastRollup(c.orgId, c.pid, metric);
        return { data: { metric, basis: 'sum of each department\'s latest confirmed Forecast version', ...shape(roll),
          departments: roll.parts.map((p) => ({ department: A.orgName(p.org_id), version: p.version ? p.version.version_no : null, landing: p.version ? (M.versionLine(p.version.forecast_version_id, metric) || {}).landing ?? null : null })),
          departments_without_version: roll.missing.map((o) => A.orgName(o)), unit: 'JPY million' }, source: src('F01', 'FY') };
      }
      const run = M.modelRun(c.pid);
      const ver = M.latestVersion(c.orgId, c.pid);
      if (!run && !ver) return { data: { metric, note: `No forecast for ${A.periodLabel(c.pid)} yet.` }, source: src('F01', 'FY') };
      const f = run ? M.forecastLive(c.orgId, c.pid, metric) : M.versionFigures(ver.forecast_version_id, metric);
      const sel = M.defaultFactorSelection(c.orgId, c.pid);
      const fyP = M.fyPeriods(c.fy);
      const factors = M.factorsFor(c.orgId, c.pid).map((x) => ({ factor_id: x.factor_id, category: x.category, title: A.aiPlain(x.title_comment_id), included: !!sel[x.factor_id], full_year_amount: M.factorAmount(x.factor_id, c.orgId, metric, fyP) }));
      const range = run ? M.baselineRange(c.orgId, metric, run.forecast_run_id) : null;
      const drivers = run ? M.keyDrivers(c.orgId, run.forecast_run_id).slice(0, 3).map((d) => ({ driver: d.driver_id, typical_full_year_op_impact: d.typicalOp })) : [];
      return { data: { metric, basis: run ? 'live forecast (ML run + adopted Actions + included Factors), not yet confirmed' : `confirmed version ${ver.version_no}`, ...shape(f),
        ml_range_80pct_without_actions: range, factors, key_drivers: drivers, latest_confirmed_version: ver ? { version: ver.version_no, as_of: A.periodLabel(ver.as_of_period_id) } : null, unit: 'JPY million' },
        source: src('F01', 'FY') };
    },

    what_if_stop_action({ action_id, metric = 'OP' }) {
      const { M } = A;
      const c = ctx();
      const a = M.action(action_id);
      if (!actionOk(a)) return { error: `${action_id} is not an Action of ${A.orgName(c.orgId)}` };
      if (!M.isOnBoard(a, c.pid)) return { error: `${action_id} is not adopted, so it is not in the Forecast` };
      if (!M.actionTargets(action_id).includes(metric)) return { error: `${metric} is not a target Metric of ${action_id} (targets: ${M.actionTargets(action_id).join(', ')})` };
      const fyP = new Set(M.fyPeriods(c.fy));
      const rows = M.effectRows(action_id, metric).filter((r) => fyP.has(r.period_id));
      const r2 = (v) => Math.round(v * 100) / 100;
      const realized = r2(rows.filter((r) => r.period_id <= c.pid).reduce((s, r) => s + (r.actual_effect || 0), 0));
      const lost = a.execution_state === 'STOPPED' ? 0 : r2(rows.filter((r) => r.period_id > c.pid).reduce((s, r) => s + (r.outlook_effect ?? r.actual_effect ?? 0), 0));
      const fc = RUN.get_forecast({ metric }).data;
      if (fc.landing === undefined) return { error: 'no Forecast to compare with' };
      const after = r2(fc.landing - lost);
      return { data: { action_id, name: A.actionNamePlain(a), metric, rule: 'A stopped Action keeps the effect realized in closed months and loses its outlook for open months (F-01).',
        realized_to_date_kept: realized, open_month_outlook_lost: lost, landing_now: fc.landing, landing_if_stopped: after, change: r2(-lost),
        budget: fc.budget, landing_vs_budget_now: fc.landing_vs_budget, landing_vs_budget_if_stopped: r2(after - fc.budget), forecast_basis: fc.basis,
        note: a.execution_state === 'STOPPED' ? 'The Action is already stopped.' : null, unit: 'JPY million' }, source: src('F01', 'WHATIF', action_id) };
    },

    get_company_documents({ query, file_name } = {}) {
      const D = window.AIMS_DOCS || { rows: [] };
      if (D.loading) return { error: 'The company documents are still loading. Try again in a moment.' };
      if (D.error) return { error: `The company documents are not available: ${D.error}` };
      const fileQ = String(file_name || '').toLowerCase();
      const rows = (D.rows || []).filter((r) => !fileQ || String(r.file_name).toLowerCase().includes(fileQ));
      if (!rows.length) return { data: { documents: [], excerpts: [], note: fileQ ? `No document matches "${file_name}".` : 'No company documents have been loaded.' } };
      const files = [...new Set(rows.map((r) => r.file_name))];
      const documents = files.map((f) => ({ file_name: f, contents: rows.filter((r) => r.file_name === f).map((r) => `${r.unit_type} ${r.unit_no}: ${r.title}`) }));
      const words = String(query || '').toLowerCase().split(/[^\p{L}\p{M}\p{N}.%]+/u).filter((w) => w.length >= 2);
      const score = (r) => {
        const title = String(r.title || '').toLowerCase(), hay = `${title} ${r.text || ''} ${r.notes || ''}`.toLowerCase();
        return words.reduce((n, w) => n + (title.includes(w) ? 3 : hay.includes(w) ? 1 : 0), 0);
      };
      const ranked = words.length ? rows.map((r) => ({ r, n: score(r) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).map((x) => x.r) : [];
      const matched = ranked.length > 0;
      const excerpts = [];
      let budget = 12000; // characters of document text per call
      for (const r of matched ? ranked : rows) {
        const len = String(r.text || '').length + String(r.notes || '').length;
        if (excerpts.length && (len > budget || excerpts.length >= (matched ? 5 : 8))) break;
        budget -= len;
        excerpts.push({ file_name: r.file_name, unit: `${r.unit_type} ${r.unit_no}`, title: r.title, text: r.text, ...(r.notes ? { speaker_notes: r.notes } : {}) });
      }
      const cited = files.map((f) => {
        const units = excerpts.filter((x) => x.file_name === f).map((x) => x.unit.replace(/^\w+ /, ''));
        return units.length ? `${f} (${excerpts.find((x) => x.file_name === f).unit.split(' ')[0]} ${units.join(', ')})` : null;
      }).filter(Boolean).join('; ');
      return { data: { data_source: D.source === 'live' ? 'SharePoint documents loaded into Fabric (doc_content)' : 'simulated copy of the company documents',
        documents, query: query || null, matched_query: matched,
        note: matched ? null : (words.length ? 'No excerpt matched the key words; the documents are returned from the start.' : null), excerpts },
        source: { screen: 'DOC', range: 'DOC', org: A.state.orgId, extra: cited } };
    },

    get_teams_messages({ query, chat, sender, since, until } = {}) {
      const T = window.AIMS_TEAMS || { messages: [], conversations: [] };
      if (T.loading) return { error: 'The Teams messages are still loading. Try again in a moment.' };
      if (T.error) return { error: `The Teams messages are not available: ${T.error}` };
      const day = /^\d{4}-\d{2}-\d{2}$/;
      if ((since && !day.test(since)) || (until && !day.test(until))) return { error: 'INVALID_INPUT: since and until must be dates like 2027-06-30' };
      const lc = (x) => String(x || '').toLowerCase();
      const convs = new Map((T.conversations || []).map((c) => [c.conversation_id, c]));
      const chatName = (id) => { const c = convs.get(id) || {}; return c.label || c.topic || c.member_names || 'Teams chat'; };
      const chatQ = lc(chat), senderQ = lc(sender);
      // Deleted messages and messages without text (calls, member changes) are never returned; edits come in their latest version.
      const live = (T.messages || []).filter((m) => !m.is_deleted && String(m.body_text || '').trim());
      const rows = live.filter((m) => (!chatQ || lc(`${chatName(m.conversation_id)} ${(convs.get(m.conversation_id) || {}).member_names || ''}`).includes(chatQ))
        && (!senderQ || lc(m.from_name).includes(senderQ))
        && (!since || String(m.created_at).slice(0, 10) >= since) && (!until || String(m.created_at).slice(0, 10) <= until))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const dataSource = T.source === 'live' ? 'Teams messages loaded into Fabric (teams_message, notebook 05)' : 'simulated Teams messages (demo)';
      const chats = [...new Set(live.map((m) => m.conversation_id))].slice(0, 20).map((id) => {
        const c = convs.get(id) || {};
        return { chat: chatName(id), type: c.conversation_type || null, members: c.member_names || null, messages: live.filter((m) => m.conversation_id === id).length };
      });
      if (!rows.length) return { data: { data_source: dataSource, chats, messages: [], note: live.length ? 'No Teams message matches these filters.' : 'No Teams messages have been loaded.' } };
      const raw = lc(query).split(/[^\p{L}\p{M}\p{N}.%]+/u).filter(Boolean);
      const words = raw.filter((w) => w.length >= 2);
      const pairs = raw.slice(1).map((w, i) => `${raw[i]} ${w}`); // keeps one-letter names together: "customer f" is not "customer b"
      const score = (m) => {
        const hay = lc(`${m.body_text} ${m.from_name} ${m.attachment_names || ''} ${chatName(m.conversation_id)}`).replace(/\s+/g, ' ');
        return words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0) + pairs.reduce((n, x) => n + (hay.includes(x) ? 2 : 0), 0);
      };
      const ranked = words.length || pairs.length ? rows.map((m) => ({ m, n: score(m) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n) : [];
      const matched = ranked.length > 0;
      const best = matched ? ranked[0].n : 0;
      const messages = [];
      let budget = 8000; // characters of message text per call
      for (const x of matched ? ranked : rows.map((m) => ({ m, n: 0 }))) {
        const m = x.m, text = String(m.body_text);
        if (messages.length && (text.length > budget || messages.length >= 25)) break;
        budget -= text.length;
        messages.push({ chat: chatName(m.conversation_id), sender: m.from_name || 'unknown', sent_utc: String(m.created_at).replace('T', ' ').slice(0, 16),
          ...(matched && x.n === best ? { best_match: true } : {}), ...(m.last_edited_at ? { edited: true } : {}), ...(m.reply_to_id ? { reply: true } : {}), text,
          ...(m.mentions ? { mentions: m.mentions } : {}), ...(m.attachment_names ? { attachments: m.attachment_names } : {}) });
      }
      messages.sort((a, b) => a.sent_utc.localeCompare(b.sent_utc)); // oldest first, so a later message that changes an earlier one reads in order
      return { data: { data_source: dataSource, query: query || null, matched_query: matched,
        note: matched ? null : (words.length ? 'No message matched the key words; the newest messages are returned.' : null),
        rule: 'Messages are what people wrote, not verified figures. Name the sender and date when you use one; when messages disagree, the later one is the current statement.',
        chats, messages },
        source: { screen: 'TEAMS', range: 'TEAMS', org: A.state.orgId, extra: [...new Set(messages.map((x) => x.chat))].join('; ') } };
    },

    open_screen({ screen, id }, turn) {
      const { M } = A;
      let params = {};
      if (screen === 'A02') {
        const p = M.point(id);
        if (!pointOk(p)) return { error: 'A02 needs a point_id of the selected organization' };
        params = { pointId: id };
      } else if (screen === 'A05' || screen === 'C03') {
        if (!actionOk(M.action(id))) return { error: `${screen} needs an action_id of the selected organization` };
        params = { actionId: id };
      }
      if (turn && !turn.buttons.some((b) => b.screen === screen && b.id === (id || null))) turn.buttons.push({ screen, id: id || null, params });
      return { data: { ok: true, button: `${scrName(screen)}${id ? ' ' + id : ''}` } };
    },
  };

  function runTool(name, input, turn) {
    const tool = TOOLS.find((x) => x.name === name);
    if (!tool) return { error: `unknown tool ${name}` };
    const bad = validate(tool, input);
    if (bad) return { error: `INVALID_INPUT: ${bad}` };
    try {
      return inEnglish(() => RUN[name](input, turn));
    } catch (e) {
      return { error: `tool failed: ${e.message}` };
    }
  }

  /* =========================================================== conversation */
  // Session-only: turns of { q, ctx, text, steps[], sources[], charts[], buttons[], status, demo, model, unknown[] }.
  // threadId: the saved chat in the app database (ai_chat_thread) once the first answer is stored; showHistory: history list open.
  const S0 = () => ({ turns: [], history: [], busy: false, draft: '', threadId: null, showHistory: false });
  // One private conversation per (demo) user: switching the user never shows someone else's chat.
  const convs = {};
  const cur = (uid = A.state.userId) => convs[uid] || (convs[uid] = S0());

  function systemPrompt(lang) {
    return [
      'You are the AI assistant (C-01) of an AI performance management app. It is a mockup: all data is simulated. The user asks about the screen they are looking at.',
      C().questionLangRule(lang),
      'Rules:',
      '1. Scope: answer about the period and organization in the context line, the data on the current screen, and data related to it: what the figures are made of or calculated from (accounts, formulas), breakdowns (department, customer, product, region, account, month), budget and prior-year comparisons, and the Insights, Actions, Individual Factors and Forecast that affect them. Company documents (get_company_documents: mission, targets, strategy, risks, roadmap) are also in scope, and so are messages people wrote in Teams (get_teams_messages: explanations, updates, decisions). Do not answer about other fiscal years or organizations outside the selected one: say it is outside the current context and suggest switching the period or organization in the header. Decline unrelated topics in one sentence.',
      '2. Numbers: get every figure from the tools and quote it as returned (JPY million unless stated). Never estimate, forecast or invent a number and do not do arithmetic yourself: the tools return variances, shares and what-if results. If no tool gives the figure, say so.',
      '3. What-if: only what_if_stop_action exists. For other scenarios explain that options are changed in F-01 (Forecast).',
      '4. Read-only: you cannot change data. If asked to add, adopt or update something, name the screen that does it and add an open_screen button.',
      '5. Charts: for a breakdown or a monthly trend call query_financials with chart=true; the app draws it under your answer. Call open_screen when the user should look at a screen.',
      '6. Mention where figures come from briefly when it helps, e.g. "(A-01, YTD Jun 2027)"; the app also lists the tool sources under your answer.',
      '7. Company documents: for goals, targets, priorities, plans or policies call get_company_documents. Quote document figures as the document states them and name the document and slide, e.g. "(Company_Mission_2027.pptx, slide 4)". Keep document targets and financial actuals apart: get actuals and budget from the financial tools, and do not compute gaps between them yourself unless a tool returns the figure.',
      '8. Teams messages: when the question is why something happened, whether it will continue, or what someone said or agreed, call get_teams_messages with a few short key words (try the customer, supplier, product or Action name). A message is a statement by a person, not a verified figure: name the sender and date, e.g. "(Teams, Somchai, 18 Jun 2027)", keep it apart from the financial figures (they come from the financial tools), and when messages disagree use the later one and mention the change. Use only what answers the question; do not repeat unrelated personal content.',
      `9. Write in the reply language stated above. Plain text: short paragraphs or lines starting with "- "; no markdown headings, tables or bold. Keep it under about 150 words unless asked for a report comment. Do not narrate your tool calls.`,
    ].join('\n');
  }

  function contextLine() {
    return inEnglish(() => {
      const c = ctx();
      const focus = c.params.pointId ? `; point in focus ${c.params.pointId}` : c.params.actionId ? `; action in focus ${c.params.actionId}` : '';
      // The reply-language rule rides with every question, so it wins over earlier turns and data in another language.
      return `[Context: screen ${scrName(c.screen)}; period ${A.periodLabel(c.pid)} (YTD ${ytdRange(c.pid)}); organization ${A.orgName(c.orgId)}${focus}; reply in the language of this question (if unclear: ${C().langLabel(A.state.lang)})]`;
    });
  }

  async function askAi(conv, turn, rerender, update) {
    const model = C().settings.model;
    turn.model = model;
    const msgs = [...conv.history, { role: 'user', content: `${contextLine()}\n${turn.q}` }];
    const toolText = [];
    const said = []; // text written alongside tool calls: the model sometimes puts its answer there and ends with an empty message
    let jsonRetries = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      // In Fabric this goes through the askClaude function (app key, server-side usage); see chat.js callClaude.
      const body = { model, max_tokens: 2048, system: systemPrompt(A.state.lang), tools: TOOLS, messages: msgs };
      turn.text = '';
      let msg;
      try {
        const res = await C().callClaude('ai_chat', body, (snap) => { turn.text = snap; update(); });
        msg = res.msg;
        turn.calls.push(res.call); // every API call is billed, tool rounds included
        jsonRetries = 0;
      } catch (e) {
        if (e.fatal || jsonRetries++ >= 2) throw new Error(e && e.message ? e.message : String(e));
        continue; // a tool input that could not be parsed at all: re-issue the turn
      }
      if (msg.stop_reason === 'refusal') throw new Error(t('c3_err_refusal'));
      const uses = msg.content.filter((b) => b.type === 'tool_use');
      msgs.push({ role: 'assistant', content: msg.content });
      const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
      if (!uses.length) {
        turn.text = text || said.join('\n\n') || t('ac_empty');
        break;
      }
      if (text) said.push(text);
      if (msg.stop_reason === 'max_tokens') throw new Error('The answer was cut off. Please ask a narrower question.');
      const results = uses.map((u) => {
        turn.steps.push(u.name);
        rerender();
        const res = runTool(u.name, u.input, turn);
        if (res.source) addSource(turn, res.source);
        if (res.chart) turn.charts.push(res.chart);
        const content = JSON.stringify(res.error ? { error: res.error } : res.data);
        toolText.push(content);
        return { type: 'tool_result', tool_use_id: u.id, content, ...(res.error ? { is_error: true } : {}) };
      });
      msgs.push({ role: 'user', content: results });
      if (step === MAX_STEPS - 1) turn.text = turn.text || t('ac_too_many');
    }
    // Follow-up answers often reuse data fetched in earlier turns, so check against every tool result still in the conversation.
    const earlier = msgs.filter((m) => m.role === 'user' && Array.isArray(m.content))
      .flatMap((m) => m.content.filter((b) => b.type === 'tool_result').map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content))));
    turn.unknown = C().unknownNumbers(turn.text, [...earlier, ...toolText].join(' ') + ' ' + contextLine());
    // Keep the exchange (with its tool calls) for follow-up questions; drop the oldest turns.
    conv.history = msgs;
    const starts = conv.history.map((m, i) => (m.role === 'user' && typeof m.content === 'string' ? i : -1)).filter((i) => i >= 0);
    if (starts.length > MAX_TURNS) conv.history = conv.history.slice(starts[starts.length - MAX_TURNS]);
  }

  function addSource(turn, s) {
    const k = `${s.screen}|${s.range}|${s.extra}`;
    if (!turn.sources.some((x) => `${x.screen}|${x.range}|${x.extra}` === k)) turn.sources.push(s);
  }

  /* ===================================================== suggested questions */
  // Work without an API key: each answer is built from the same tools (prepared wording, real figures).
  const fmt = (v) => A.fmt(v, 2);
  const fs = (v) => A.fmtSigned(v, 2);
  function suggestions() {
    const { M } = A;
    const c = ctx();
    const list = [];
    const a = c.params.actionId && actionOk(M.action(c.params.actionId)) ? M.action(c.params.actionId) : null;
    if (c.params.pointId && pointOk(M.point(c.params.pointId)) && M.pointSnapshot(c.params.pointId, c.pid)) list.push({ id: 'point', q: t('ac_s_point', { id: c.params.pointId }) });
    if (a && M.isOnBoard(a, c.pid) && M.actionTargets(a.action_id).includes('OP')) list.push({ id: 'whatif', q: t('ac_s_whatif', { id: a.action_id }) });
    if (['A03', 'A04', 'A05', 'C03'].includes(c.screen)) list.push({ id: 'behind', q: t('ac_s_behind') });
    if (c.screen === 'F01') list.push({ id: 'fcst', q: t('ac_s_fcst') });
    list.push({ id: 'op', q: t('ac_s_op') });
    list.push({ id: 'break', q: t('ac_s_break', { dim: t(M.org(c.orgId).is_leaf ? 'ac_dim_customer' : 'ac_dim_org') }) });
    list.push({ id: 'sga', q: t('ac_s_sga') });
    return list.slice(0, 4);
  }

  function demoAnswer(id, turn) {
    const { M } = A;
    const c = ctx();
    const tool = (name, input = {}) => {
      turn.steps.push(name);
      const res = runTool(name, input, turn);
      if (res.source) addSource(turn, res.source);
      if (res.chart) turn.charts.push(res.chart);
      return res;
    };
    const metricName = (m) => A.metricName(m);
    if (id === 'op') {
      const k = tool('get_kpis').data.kpis.find((x) => x.metric === 'OP');
      const pts = tool('get_points');
      const top = pts.data.points.slice(0, 3).map((p) => `${p.point_id} (${fs(p.impact_ytd.OP ?? 0)})`).join(', ') || '–';
      tool('open_screen', { screen: 'A01' });
      return t('ac_d_op', { a: fmt(k.ytd.actual), b: fmt(k.ytd.budget), v: fs(k.ytd.variance), dir: t(k.ytd.variance >= 0 ? 'ac_above' : 'ac_below'), pts: top, o: fs(pts.data.variance_not_explained_by_points_ytd.OP) });
    }
    if (id === 'break') {
      const dim = M.org(c.orgId).is_leaf ? 'customer' : 'org';
      const q = tool('query_financials', { measure: 'OP', group_by: [dim], chart: true, top: 6 }).data;
      const list = q.rows.slice(0, 3).map((r) => `${r.label} ${fs(r.variance_vs_budget)}`).join(', ');
      return t('ac_d_break', { dim: t(dim === 'org' ? 'ac_dim_org' : 'ac_dim_customer'), list, v: fs(q.total.variance_vs_budget) });
    }
    if (id === 'sga') {
      const d = tool('get_metric_definition', { metric: 'SGA' }).data;
      tool('query_financials', { measure: 'SGA', group_by: ['account'], chart: true });
      return t('ac_d_sga', { accounts: d.accounts.map((x) => x.name).join(', '), a: fmt(d.ytd.actual), b: fmt(d.ytd.budget), v: fs(d.ytd.variance) });
    }
    if (id === 'point') {
      const d = tool('get_points', { point_id: c.params.pointId }).data;
      const causes = d.causes.slice(0, 2).map((x) => `${x.text} (${fs(x.impact.operating_profit)})`).join(' / ') || '–';
      return t('ac_d_point', { id: d.point_id, title: d.title, op: fs(d.impact_ytd.OP ?? 0), causes, n: d.proposals, e: d.executing_actions });
    }
    if (id === 'whatif') {
      const d = tool('what_if_stop_action', { action_id: c.params.actionId, metric: 'OP' }).data;
      tool('open_screen', { screen: 'F01' });
      return t('ac_d_whatif', { id: d.action_id, r: fmt(d.realized_to_date_kept), rem: fmt(d.open_month_outlook_lost), l0: fmt(d.landing_now), l1: fmt(d.landing_if_stopped), b: fmt(d.budget) });
    }
    if (id === 'behind') {
      const d = tool('get_actions', { metric: 'OP' }).data;
      const behind = d.adopted_actions.filter((x) => typeof x.effect === 'object' && (x.effect.outlook_vs_plan < 0 || ['DELAYED', 'AT_RISK'].includes(x.ai_status)));
      behind.slice(0, 2).forEach((x) => tool('open_screen', { screen: 'A05', id: x.action_id }));
      return behind.length
        ? t('ac_d_behind', { list: behind.map((x) => `${x.action_id} ${x.name} (${t('ac_progress')} ${x.progress_pct}% / ${x.expected_progress_pct}%, ${t('ac_outlook_vs_plan')} ${fs(x.effect.outlook_vs_plan)})`).join('\n- ') })
        : t('ac_d_behind_none', { m: A.periodLabel(c.pid) });
    }
    if (id === 'fcst') {
      const d = tool('get_forecast', { metric: 'OP' }).data;
      if (d.landing === undefined) return d.note;
      return t('ac_d_fcst', { l: fmt(d.landing), b: fmt(d.budget), v: fs(d.landing_vs_budget), base: fmt(d.forecast_without_actions), act: fs(d.adopted_actions), fac: fs(d.individual_factors) });
    }
    return '';
  }

  /* ==================================================================== UI */
  const panel = () => document.getElementById('chatpanel');
  const blankTurn = (q, ctxText) => ({ q, ctx: ctxText, text: '', steps: [], sources: [], charts: [], buttons: [], status: 'working', demo: false, model: null, unknown: [], calls: [] });
  function newTurn(q) {
    const c = ctx();
    return Object.assign(blankTurn(q, ctxLabel()), { ctxData: { screen: c.screen, periodId: c.pid, orgId: c.orgId, lang: A.state.lang } });
  }

  /* ============================================== saved chats (app database) */
  const api = () => (window.AimsLive && window.AimsLive.api) || null;
  const hist = { items: null, loading: false, error: '' };
  const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; } };

  /** Stores the question, the answer and the usage it caused; the first answer creates the saved chat. */
  async function saveTurn(conv, turn) {
    const a = api();
    if (!a) return;
    try {
      const res = await a.saveChatTurn({
        threadId: conv.threadId || undefined,
        question: turn.q,
        answer: turn.text,
        context: JSON.stringify({ label: turn.ctx, ...turn.ctxData }),
        sources: JSON.stringify({ sources: turn.sources, charts: turn.charts, buttons: turn.buttons, steps: turn.steps, unknown: turn.unknown }),
        apiMessages: JSON.stringify(conv.history),
        model: turn.model || '',
        calls: turn.calls,
      });
      conv.threadId = res.threadId;
      hist.items = null; // the list changed; reload when it is opened again
      A.Usage.set(res.usage);
    } catch (e) {
      console.warn('Chat not saved:', e);
      A.toast(t('ac_save_failed', { e: e.message || String(e) }), true);
      A.Usage.record('ai_chat', turn.calls); // the tokens were still used
    }
  }

  /** Rebuilds the on-screen turns and the conversation sent to Claude from a saved chat. */
  function fromSaved(threadId, msgs) {
    const conv = S0();
    conv.threadId = threadId;
    let pending = null;
    for (const m of msgs) {
      if (m.role === 'user') {
        const c = parse(m.context, {});
        pending = Object.assign(blankTurn(m.content, c.label || ''), { ctxData: c });
      } else if (m.role === 'assistant' && pending) {
        const s = parse(m.sources, {});
        Object.assign(pending, {
          text: m.content, status: 'done', model: m.model || null,
          sources: s.sources || [], charts: s.charts || [], buttons: s.buttons || [], steps: s.steps || [], unknown: s.unknown || [],
        });
        conv.turns.push(pending);
        pending = null;
        if (m.apiMessages) conv.history = parse(m.apiMessages, conv.history);
      }
    }
    return conv;
  }

  async function loadHistory() {
    const a = api();
    if (!a || hist.loading) return;
    hist.loading = true; hist.error = '';
    try { hist.items = await a.listChatThreads(); } catch (e) { hist.error = e.message || String(e); }
    hist.loading = false;
    if ((cur().showHistory || size.wide) && A.state.chatOpen) render();
  }

  async function openSaved(threadId) {
    const a = api();
    if (!a || cur().busy) return;
    try {
      const msgs = await a.getChatThread(threadId);
      convs[A.state.userId] = fromSaved(threadId, msgs);
    } catch (e) { A.toast(e.message || String(e), true); return; }
    render();
  }

  async function deleteSaved(threadId) {
    const a = api();
    if (!a) return;
    try { await a.deleteChatThread(threadId); } catch (e) { A.toast(e.message || String(e), true); return; }
    hist.items = (hist.items || []).filter((x) => x.threadId !== threadId);
    if (cur().threadId === threadId) { const keep = cur(); convs[A.state.userId] = Object.assign(S0(), { showHistory: keep.showHistory }); }
    render();
  }

  function historyHtml() {
    const { esc } = A;
    if (hist.loading || hist.items === null) return `<p class="muted small">${esc(hist.error ? t('ac_hist_error', { e: hist.error }) : t('ac_hist_loading'))}</p>`;
    if (!hist.items.length) return `<p class="muted small">${esc(t('ac_hist_empty'))}</p>`;
    const when = (iso) => new Date(iso).toLocaleString(I18N.locale(), { dateStyle: 'medium', timeStyle: 'short' });
    return `<ul class="ac-hist">${hist.items.map((x) => `<li class="${x.threadId === cur().threadId ? 'on' : ''}">
        <button class="linkbtn ac-hist-open" data-ac-hist-open="${esc(x.threadId)}">${esc(x.title || '—')}</button>
        <span class="hint">${esc(when(x.lastMessageAt))}</span>
        <button class="linkbtn" data-ac-hist-del="${esc(x.threadId)}" aria-label="${esc(t('ac_hist_delete'))}" title="${esc(t('ac_hist_delete'))}">✕</button>
      </li>`).join('')}</ul>`;
  }

  function chartHtml(ch) {
    const { Chart } = A;
    const r2 = (v) => Math.round(v * 100) / 100;
    if (ch.isTime) {
      const colors = { ACT: '#2a78d6', BUD: '#9aa4b2', PY: '#eda100', FCST: '#1baf7a' };
      const series = ch.scenarios.map((s) => ({ name: t('ac_sc_' + s), type: s === 'ACT' || s === 'BUD' ? 'bar' : 'line', color: colors[s], values: ch.rows.map((r) => r[s] ?? null) }));
      return Chart.monthly(series, { width: 360, height: 180, labels: ch.rows.map((r) => (ch.group_by === 'period' ? A.monthLabel(Number(r.key)) : r.label)) });
    }
    // Variance bars: green / red by whether the gap is favorable for this measure (over budget on a cost is red).
    // Plain breakdowns (no budget comparison) are magnitudes, so one neutral color.
    const items = ch.rows.map((r) => {
      const value = ch.hasVar ? r.variance_vs_budget : r2(r[ch.scenarios.includes('ACT') ? 'ACT' : ch.scenarios[0]]);
      const color = !ch.hasVar ? 'var(--accent)' : value === 0 ? 'var(--muted)' : A.M.biFavorable(ch.measure, value) ? 'var(--good)' : 'var(--bad)';
      return { label: r.label, value, color };
    });
    return `<div class="hint">${A.esc(ch.hasVar ? t('ac_chart_var', { m: ch.measure === 'COGS' ? 'COGS' : A.metricName(ch.measure) }) : (ch.measure === 'COGS' ? 'COGS' : A.metricName(ch.measure)))}</div>${Chart.hbar(items, { width: 360, rowH: 20, labelW: 130 })}`;
  }
  function sourceLabel(s) {
    if (s.screen === 'DOC') return `${t('ac_doc')}: ${s.extra}`;
    if (s.screen === 'TEAMS') return `${t('ac_teams')}: ${s.extra}`;
    const scr = { A01: 'A01', A02: 'A02', A03: 'A03', A05: 'A05', B01: 'B01', F01: 'F01' }[s.screen] || s.screen;
    const range = s.range === 'YTD' ? `${t('ac_ytd')} ${A.periodLabel(A.state.periodId)}` : s.range === 'MONTH' ? A.periodLabel(A.state.periodId)
      : s.range === 'FY' || s.range === 'WHATIF' ? `FY${A.M.period(A.state.periodId).fiscal_year}` : s.range === 'DEF' ? t('ac_def') : A.periodLabel(A.state.periodId);
    return `${A.SCREEN_ID[scr] || scr} ${t('scr_' + scr)} · ${range} · ${A.orgName(s.org)}${s.extra ? ' · ' + s.extra : ''}`;
  }
  function turnHtml(turn, i) {
    const { esc } = A;
    const stepLine = turn.status === 'working'
      ? `<div class="ac-steps">${esc(t('ac_working'))}${turn.steps.length ? ' ' + turn.steps.map((s) => `<span class="ac-step">🔎 ${esc(t('ac_tool_' + s))}</span>`).join(' ') : ''}</div>` : '';
    const body = turn.status === 'error' ? `<span class="bad">${esc(turn.error)}</span>` : esc(turn.text || '');
    const meta = turn.status === 'done' ? `<span class="hint">${esc(turn.demo ? t('ac_demo_tag') : C().modelName(turn.model))}</span>` : '';
    const warn = turn.unknown && turn.unknown.length ? `<div class="warnline">⚠ ${esc(t('ac_unverified', { n: turn.unknown.join(', ') }))}</div>` : '';
    const charts = turn.status === 'done' ? turn.charts.map((ch) => `<div class="ac-chart">${chartHtml(ch)}</div>`).join('') : '';
    const btns = turn.status === 'done' && turn.buttons.length ? `<div class="ac-btns">${turn.buttons.map((b, k) => `<button class="btn small" data-ac-open="${i}:${k}">${esc(t('ac_open', { s: scrName(b.screen) }))}${b.id ? ' ' + esc(b.id) : ''}</button>`).join('')}</div>` : '';
    const srcs = turn.status === 'done' && turn.sources.length ? `<div class="ac-src"><b>${esc(t('ac_sources'))}</b> ${turn.sources.map((s) => `<span>${esc(sourceLabel(s))}</span>`).join('')}</div>` : '';
    return `<div class="ac-q"><div class="ac-ctx">${esc(turn.ctx)}</div>${esc(turn.q)}</div>
      <div class="ac-a" data-turn="${i}"><div class="c3-meta"><b class="ai-who">AI</b> ${meta}</div>${stepLine}<div class="c3-body" data-ac-text>${body}</div>${warn}${charts}${btns}${srcs}</div>`;
  }

  /* ================================================== panel width (drag + expand) */
  // Side width the user dragged to, and whether the chat is full screen; kept per browser (light preference only).
  // Full screen lays the chat over the whole window, so the screen underneath keeps its own layout.
  const MIN_W = 320;
  const store = { get(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* storage unavailable */ } } };
  const size = { width: Number(store.get('aims.chat.width')) || 400, wide: store.get('aims.chat.wide') === '1' };
  const maxW = () => Math.max(MIN_W, window.innerWidth - 360); // always leave room for the screen
  const clampW = (w) => Math.min(maxW(), Math.max(MIN_W, Math.round(w)));
  function applyWidth(p) {
    if (!p) return;
    p.classList.toggle('chat-full', size.wide);
    p.style.width = size.wide ? '' : `${clampW(size.width)}px`;
  }
  function setFull(on) { size.wide = on; store.set('aims.chat.wide', on ? '1' : '0'); render(); }
  function setWidth(p, w, save) {
    size.width = clampW(w); size.wide = false; applyWidth(p);
    if (save) { store.set('aims.chat.width', String(size.width)); store.set('aims.chat.wide', '0'); }
  }
  function bindResize(p) {
    const h = p.querySelector('[data-ac-resize]');
    if (!h) return;
    h.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      p.classList.add('resizing');
      const right = p.getBoundingClientRect().right;
      const move = (ev) => setWidth(p, right - ev.clientX, false);
      const up = () => {
        h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up);
        p.classList.remove('resizing'); setWidth(p, p.getBoundingClientRect().width, true); render();
      };
      h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
    });
    h.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 120 : 40;
      if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth(p, p.getBoundingClientRect().width + step, true); }
      if (e.key === 'ArrowRight') { e.preventDefault(); setWidth(p, p.getBoundingClientRect().width - step, true); }
    });
  }
  window.addEventListener('resize', () => { if (A.state.chatOpen) applyWidth(panel()); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && size.wide && A.state.chatOpen) setFull(false); });

  function render() {
    const p = panel();
    if (!p) return;
    const { esc } = A;
    const conv = cur();
    const turns = conv.turns.map(turnHtml).join('');
    const sugg = conv.busy ? '' : `<div class="ac-sugg"><div class="hint">${esc(t('ac_suggest'))}</div>${suggestions().map((s) => `<button class="chip" data-ac-sugg="${s.id}">${esc(s.q)}</button>`).join('')}</div>`;
    const keyNote = C().aiReady() ? '' : `<p class="hint">${esc(t('ac_needs_key'))}</p>`;
    const histBtn = api() && !size.wide ? `<button class="btn small ghost ${conv.showHistory ? 'on' : ''}" data-ac-hist aria-pressed="${conv.showHistory}">${esc(t('ac_hist'))}</button>` : '';
    // Full screen: saved chats sit in a sidebar (like Claude); side panel: behind the History button.
    const showHist = conv.showHistory && !size.wide;
    if ((showHist || (size.wide && api())) && hist.items === null && !hist.loading) loadHistory();
    const newBtn = `<button class="btn small ${size.wide ? 'ac-side-new' : 'ghost'}" data-ac-new ${conv.turns.length && !conv.busy ? '' : 'disabled'}>${size.wide ? '+ ' : ''}${esc(t('ac_new'))}</button>`;
    const side = size.wide ? `<nav class="ac-side" aria-label="${esc(t('ac_hist'))}">${newBtn}
        <div class="ac-side-title">${esc(t('ac_hist'))}</div>
        ${api() ? historyHtml() : `<p class="muted small">${esc(t('ac_hist_offline'))}</p>`}</nav>` : '';
    const body = showHist
      ? `<div class="ac-msgs" id="ac-msgs"><div class="hint">${esc(t('ac_hist_title'))}</div>${historyHtml()}</div>`
      : `<div class="ac-msgs" id="ac-msgs">${turns || `<p class="muted small">${esc(t('ac_hello'))}</p>`}${sugg}</div>`;
    const wideLabel = t(size.wide ? 'ac_restore' : 'ac_expand');
    applyWidth(p);
    p.innerHTML = `${size.wide ? '' : `<div class="ac-resize" data-ac-resize role="separator" aria-orientation="vertical" tabindex="0"
        aria-label="${esc(t('ac_resize'))}" title="${esc(t('ac_resize'))}"></div>`}${size.wide ? `<div class="ac-full">${side}` : ''}<div class="ac-wrap">
      <div class="ac-head"><h2>C-01 ${esc(t('ai_chat'))}</h2>
        ${histBtn}
        ${size.wide ? '' : newBtn}
        <button class="btn small ghost" data-ac-wide aria-pressed="${size.wide}" aria-label="${esc(wideLabel)}" title="${esc(wideLabel)}">${size.wide ? '⤡' : '⤢'}</button>
        <button class="btn small ghost" data-ac-close aria-label="${esc(t('ac_close'))}" title="${esc(t('ac_close'))}">✕</button></div>
      <div class="ac-context"><b>${esc(t('ac_context'))}:</b> ${esc(ctxLabel())}</div>
      ${A.Usage.barHtml()}
      ${C().aiBarHtml()}
      ${body}
      <div class="ac-compose">${keyNote}
        <div class="c3-row"><textarea id="ac-text" rows="2" placeholder="${esc(t('ac_ph'))}" ${conv.busy ? 'disabled' : ''}>${esc(conv.draft)}</textarea>
        <button class="btn primary" data-ac-send ${conv.busy ? 'disabled' : ''}>${esc(t('c3_send'))}</button></div></div>
    </div>${size.wide ? '</div>' : ''}`;
    mount(p);
  }
  const scrollDown = () => { const b = document.getElementById('ac-msgs'); if (b) b.scrollTop = b.scrollHeight; };

  async function ask(q, suggestionId) {
    const conv = cur(); // the asker's conversation, even if the demo user is switched while the AI writes
    if (conv.busy || !q.trim()) return;
    const turn = newTurn(q.trim());
    conv.turns.push(turn);
    conv.busy = true;
    conv.draft = '';
    conv.showHistory = false;
    render(); scrollDown();
    const mineShown = () => cur() === conv && A.state.chatOpen;
    const update = () => {
      if (!mineShown()) return;
      const el = document.querySelector(`#chatpanel [data-turn="${conv.turns.indexOf(turn)}"] [data-ac-text]`);
      if (el) { el.textContent = turn.text; scrollDown(); }
    };
    try {
      if (C().aiReady() && A.Usage.overLimit()) throw new Error(t('us_blocked'));
      if (!C().aiReady()) {
        if (!suggestionId) throw new Error(t('ac_needs_key'));
        const text = demoAnswer(suggestionId, turn);
        turn.demo = true;
        const full = `${text}\n${t('ac_demo_note')}`;
        for (let k = 0; k <= full.length; k += 8) { turn.text = full.slice(0, k); update(); await new Promise((r) => setTimeout(r, 10)); }
        turn.text = full;
      } else {
        await askAi(conv, turn, () => { if (mineShown()) { render(); scrollDown(); } }, update);
      }
      turn.status = 'done';
    } catch (e) {
      Object.assign(turn, { status: 'error', error: e.message });
    }
    if (!turn.demo) {
      if (turn.status === 'done') await saveTurn(conv, turn);
      else A.Usage.record('ai_chat', turn.calls); // a failed turn still used the tokens of the calls that ran
    }
    conv.busy = false;
    if (mineShown()) { render(); scrollDown(); }
  }

  function mount(p) {
    const conv = cur();
    const ta = p.querySelector('#ac-text');
    if (ta) {
      ta.addEventListener('input', () => { conv.draft = ta.value; });
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); ask(ta.value); } });
    }
    const send = p.querySelector('[data-ac-send]');
    if (send) send.addEventListener('click', () => ask(ta.value));
    p.querySelectorAll('[data-ac-sugg]').forEach((b) => b.addEventListener('click', () => ask(b.textContent, b.dataset.acSugg)));
    p.querySelectorAll('[data-ac-open]').forEach((b) => b.addEventListener('click', () => {
      const [i, k] = b.dataset.acOpen.split(':').map(Number);
      const btn = conv.turns[i] && conv.turns[i].buttons[k];
      if (!btn) return;
      if (size.wide) setFull(false); // full screen covers the page, so step back to the side panel to show it
      A.go(btn.screen, btn.params);
    }));
    p.querySelectorAll('[data-ac-new]').forEach((nw) => nw.addEventListener('click', () => { if (!conv.busy) { convs[A.state.userId] = S0(); render(); } }));
    const hb = p.querySelector('[data-ac-hist]');
    if (hb) hb.addEventListener('click', () => { conv.showHistory = !conv.showHistory; if (conv.showHistory) hist.items = null; render(); });
    p.querySelectorAll('[data-ac-hist-open]').forEach((b) => b.addEventListener('click', () => openSaved(b.dataset.acHistOpen)));
    p.querySelectorAll('[data-ac-hist-del]').forEach((b) => b.addEventListener('click', () => {
      if (window.confirm(t('ac_hist_confirm'))) deleteSaved(b.dataset.acHistDel);
    }));
    const cl = p.querySelector('[data-ac-close]');
    if (cl) cl.addEventListener('click', () => { A.state.chatOpen = false; A.render(); });
    const wb = p.querySelector('[data-ac-wide]');
    if (wb) wb.addEventListener('click', () => setFull(!size.wide));
    bindResize(p);
    C().bindAiBar(p, () => { if (ta) conv.draft = ta.value; });
    scrollDown();
  }

  A.AiChat = { render, ask, TOOLS, runTool, reset: () => { delete convs[A.state.userId]; }, get conv() { return cur(); } };

  /* ================================================================ strings */
  I18N.add({
    en: {
      ac_hist: 'History', ac_hist_offline: 'Saved chats appear when the app runs on Fabric and you are signed in.', ac_hist_title: 'Your saved chats (newest first)', ac_hist_loading: 'Loading saved chats…', ac_hist_empty: 'No saved chats yet.', ac_hist_error: 'Could not load saved chats: {e}', ac_hist_delete: 'Delete chat', ac_hist_confirm: 'Delete this chat from your history?', ac_save_failed: 'The chat was not saved: {e}',
      ac_new: 'New chat', ac_close: 'Close', ac_expand: 'Full screen', ac_restore: 'Exit full screen (Esc)', ac_resize: 'Drag to resize the chat (arrow keys also work)', ac_context: 'Context', ac_ph: 'Ask about this screen… (Ctrl+Enter to send)',
      ac_hello: 'Ask about the figures on this screen and the data behind them (accounts, breakdowns, Insights, Actions, Forecast). Answers use the period and organization above; the AI only quotes figures from the app and cannot change data.',
      ac_suggest: 'Suggested questions', ac_needs_key: 'Free-text questions need an API key. Try a suggested question, or set a key above.',
      ac_working: 'Looking at the data…', ac_sources: 'Sources:', ac_open: 'Open {s}', ac_empty: 'The AI returned no text. Please ask again.', ac_demo_tag: 'pre-written demo answer',
      ac_demo_note: '(Pre-written demo answer built from the app\'s data. Set an API key to ask your own questions.)',
      ac_unverified: 'Check: {n} does not appear in the data the AI looked at.', ac_too_many: 'The question needed too many steps. Please ask a narrower question.',
      ac_ytd: 'YTD', ac_def: 'definition', ac_chart_var: '{m}: actual − budget', ac_sc_ACT: 'Actual', ac_sc_BUD: 'Budget', ac_sc_PY: 'Prior year', ac_sc_FCST: 'Forecast',
      ac_tool_get_screen_context: 'screen', ac_tool_get_kpis: 'KPIs', ac_tool_get_metric_definition: 'Metric definition', ac_tool_query_financials: 'BI query',
      ac_tool_get_points: 'Insights', ac_tool_get_actions: 'Actions', ac_tool_get_forecast: 'Forecast', ac_tool_what_if_stop_action: 'what-if', ac_tool_open_screen: 'link', ac_tool_get_company_documents: 'company documents', ac_tool_get_teams_messages: 'Teams messages', ac_doc: 'Document', ac_teams: 'Teams',
      ac_dim_org: 'department', ac_dim_customer: 'customer', ac_above: 'above', ac_below: 'below', ac_progress: 'progress', ac_outlook_vs_plan: 'outlook vs plan',
      ac_s_op: 'Why is operating profit different from budget?', ac_s_break: 'Break down the operating profit gap by {dim}', ac_s_sga: 'How is SG&A calculated?',
      ac_s_point: 'Summarize Insight {id}', ac_s_whatif: 'What if {id} is stopped?', ac_s_behind: 'Which Actions are behind plan?', ac_s_fcst: 'What drives the landing versus budget?',
      ac_d_op: 'Operating profit YTD is {a} against a budget of {b}, {v} ({dir} budget). The largest Insights are {pts}. Variance not explained by Insights: {o}.',
      ac_d_break: 'Operating profit actual minus budget YTD by {dim}: the largest gaps are {list}. Total gap {v}.',
      ac_d_sga: 'SG&A is the sum of these expense accounts: {accounts}. Operating profit = gross profit − SG&A, so higher SG&A lowers profit. YTD SG&A is {a} against a budget of {b} ({v}).',
      ac_d_point: '{id} {title}: operating profit impact YTD {op}. Main causes: {causes}. Actions: {n} proposed, {e} executing.',
      ac_d_whatif: 'If {id} stopped now, it keeps the {r} already realized and loses {rem} of open-month outlook. The operating profit landing would move from {l0} to {l1} (budget {b}).',
      ac_d_behind: 'Behind plan:\n- {list}', ac_d_behind_none: 'No adopted Action is behind plan as of {m}.',
      ac_d_fcst: 'The operating profit landing is {l} against a budget of {b} ({v}). Without Actions the forecast is {base}; adopted Actions add {act} and Individual Factors {fac}.',
    },
    ja: {
      ac_hist: '履歴', ac_hist_offline: '保存したチャットは、Fabric 上でサインインしたときに表示されます。', ac_hist_title: '保存したチャット（新しい順）', ac_hist_loading: '保存したチャットを読み込み中…', ac_hist_empty: '保存したチャットはまだありません。', ac_hist_error: '保存したチャットを読み込めません: {e}', ac_hist_delete: 'チャットを削除', ac_hist_confirm: 'このチャットを履歴から削除しますか？', ac_save_failed: 'チャットを保存できませんでした: {e}',
      ac_new: '新しいチャット', ac_close: '閉じる', ac_expand: '全画面', ac_restore: '全画面を終了 (Esc)', ac_resize: 'ドラッグして幅を変更（矢印キーも可）', ac_context: '文脈', ac_ph: 'この画面について質問…（Ctrl+Enterで送信）',
      ac_hello: 'この画面の数値と、その元になるデータ（科目・内訳・インサイト・施策・着地見込）について質問できます。回答は上の年月度・組織が前提です。AIはアプリの数値だけを引用し、データは変更できません。',
      ac_suggest: '質問の例', ac_needs_key: '自由入力の質問にはAPIキーが必要です。質問の例を試すか、上でキーを設定してください。',
      ac_working: 'データを確認中…', ac_sources: '出典：', ac_open: '{s} を開く', ac_empty: 'AIから回答がありませんでした。もう一度質問してください。', ac_demo_tag: 'デモ用の定型回答',
      ac_demo_note: '（アプリのデータから作成したデモ用の定型回答です。自由な質問にはAPIキーを設定してください。）',
      ac_unverified: '確認：{n} はAIが参照したデータにありません。', ac_too_many: '手順が多すぎました。質問を絞ってください。',
      ac_ytd: '累計', ac_def: '定義', ac_chart_var: '{m}：実績－予算', ac_sc_ACT: '実績', ac_sc_BUD: '予算', ac_sc_PY: '前年', ac_sc_FCST: '着地見込',
      ac_tool_get_screen_context: '画面', ac_tool_get_kpis: 'KPI', ac_tool_get_metric_definition: 'Metricsの定義', ac_tool_query_financials: 'BI照会',
      ac_tool_get_points: 'インサイト', ac_tool_get_actions: '施策', ac_tool_get_forecast: '着地見込', ac_tool_what_if_stop_action: '試算', ac_tool_open_screen: 'リンク', ac_tool_get_company_documents: '社内資料', ac_tool_get_teams_messages: 'Teamsメッセージ', ac_doc: '資料', ac_teams: 'Teams',
      ac_dim_org: '部門', ac_dim_customer: '顧客', ac_above: '上回る', ac_below: '下回る', ac_progress: '進捗', ac_outlook_vs_plan: '見込－計画',
      ac_s_op: '営業利益が予算と違うのはなぜ？', ac_s_break: '営業利益の差を{dim}別に分解して', ac_s_sga: '販管費はどう計算されている？',
      ac_s_point: 'インサイト {id} を要約して', ac_s_whatif: '{id} を中止したら？', ac_s_behind: '計画より遅れている施策は？', ac_s_fcst: '着地見込と予算の差の要因は？',
      ac_d_op: '営業利益の累計は {a}（予算 {b}）で、差は {v}（予算を{dir}）です。主なインサイトは {pts} です。インサイトで説明できない差：{o}。',
      ac_d_break: '{dim}別の営業利益（累計、実績－予算）で差が大きいのは {list} です。差の合計 {v}。',
      ac_d_sga: '販管費は次の費用科目の合計です：{accounts}。営業利益＝売上総利益－販管費のため、販管費が増えると利益が減ります。販管費の累計は {a}（予算 {b}、差 {v}）です。',
      ac_d_point: '{id} {title}：営業利益への影響（累計）{op}。主な原因：{causes}。施策：提案 {n} 件、実行中 {e} 件。',
      ac_d_whatif: '{id} を今中止すると、実現済みの {r} は残り、未経過月の見込 {rem} がなくなります。営業利益の着地見込は {l0} から {l1} になります（予算 {b}）。',
      ac_d_behind: '計画より遅れている施策：\n- {list}', ac_d_behind_none: '{m} 時点で計画より遅れている採用済み施策はありません。',
      ac_d_fcst: '営業利益の着地見込は {l}（予算 {b}、差 {v}）です。施策なしの予測は {base}、採用済み施策が {act}、個別要因が {fac} です。',
    },
    th: {
      ac_hist: 'ประวัติ', ac_hist_offline: 'แชทที่บันทึกไว้จะแสดงเมื่อเปิดแอปบน Fabric และลงชื่อเข้าใช้แล้ว', ac_hist_title: 'แชทที่บันทึกไว้ (ล่าสุดก่อน)', ac_hist_loading: 'กำลังโหลดแชทที่บันทึกไว้…', ac_hist_empty: 'ยังไม่มีแชทที่บันทึกไว้', ac_hist_error: 'โหลดแชทที่บันทึกไว้ไม่ได้: {e}', ac_hist_delete: 'ลบแชท', ac_hist_confirm: 'ลบแชทนี้ออกจากประวัติใช่ไหม?', ac_save_failed: 'บันทึกแชทไม่สำเร็จ: {e}',
      ac_new: 'แชทใหม่', ac_close: 'ปิด', ac_expand: 'เต็มจอ', ac_restore: 'ออกจากเต็มจอ (Esc)', ac_resize: 'ลากเพื่อปรับความกว้าง (ใช้ปุ่มลูกศรได้)', ac_context: 'บริบท', ac_ph: 'ถามเกี่ยวกับหน้าจอนี้… (Ctrl+Enter เพื่อส่ง)',
      ac_hello: 'ถามเกี่ยวกับตัวเลขในหน้าจอนี้และข้อมูลเบื้องหลัง (บัญชี การแยกย่อย Insight แอคชัน การคาดการณ์) คำตอบอ้างอิงงวดและองค์กรด้านบน AI อ้างอิงเฉพาะตัวเลขในแอปและแก้ไขข้อมูลไม่ได้',
      ac_suggest: 'ตัวอย่างคำถาม', ac_needs_key: 'คำถามแบบพิมพ์เองต้องใช้ API key ลองใช้ตัวอย่างคำถาม หรือตั้งค่า key ด้านบน',
      ac_working: 'กำลังดูข้อมูล…', ac_sources: 'แหล่งที่มา:', ac_open: 'เปิด {s}', ac_empty: 'AI ไม่ได้ส่งคำตอบกลับมา โปรดถามอีกครั้ง', ac_demo_tag: 'คำตอบตัวอย่างสำหรับเดโม',
      ac_demo_note: '(คำตอบตัวอย่างที่สร้างจากข้อมูลในแอป ตั้งค่า API key เพื่อถามคำถามของคุณเอง)',
      ac_unverified: 'ตรวจสอบ: {n} ไม่มีอยู่ในข้อมูลที่ AI ใช้', ac_too_many: 'คำถามนี้ใช้หลายขั้นตอนเกินไป โปรดถามให้แคบลง',
      ac_ytd: 'สะสม', ac_def: 'นิยาม', ac_chart_var: '{m}: ผลจริง − งบประมาณ', ac_sc_ACT: 'ผลจริง', ac_sc_BUD: 'งบประมาณ', ac_sc_PY: 'ปีก่อน', ac_sc_FCST: 'คาดการณ์',
      ac_tool_get_screen_context: 'หน้าจอ', ac_tool_get_kpis: 'KPI', ac_tool_get_metric_definition: 'นิยาม Metric', ac_tool_query_financials: 'คิวรี BI',
      ac_tool_get_points: 'Insight', ac_tool_get_actions: 'แอคชัน', ac_tool_get_forecast: 'คาดการณ์', ac_tool_what_if_stop_action: 'จำลอง', ac_tool_open_screen: 'ลิงก์', ac_tool_get_company_documents: 'เอกสารบริษัท', ac_tool_get_teams_messages: 'ข้อความ Teams', ac_doc: 'เอกสาร', ac_teams: 'Teams',
      ac_dim_org: 'แผนก', ac_dim_customer: 'ลูกค้า', ac_above: 'สูงกว่า', ac_below: 'ต่ำกว่า', ac_progress: 'ความคืบหน้า', ac_outlook_vs_plan: 'คาดการณ์เทียบแผน',
      ac_s_op: 'ทำไมกำไรจากการดำเนินงานต่างจากงบประมาณ?', ac_s_break: 'แยกส่วนต่างกำไรจากการดำเนินงานตาม{dim}', ac_s_sga: 'ค่าใช้จ่ายขายและบริหารคำนวณอย่างไร?',
      ac_s_point: 'สรุป Insight {id}', ac_s_whatif: 'ถ้าหยุด {id} จะเป็นอย่างไร?', ac_s_behind: 'แอคชันใดล่าช้ากว่าแผน?', ac_s_fcst: 'อะไรทำให้คาดการณ์ต่างจากงบประมาณ?',
      ac_d_op: 'กำไรจากการดำเนินงานสะสมอยู่ที่ {a} เทียบงบประมาณ {b} ส่วนต่าง {v} ({dir}งบประมาณ) Insight ที่ใหญ่ที่สุดคือ {pts} ส่วนต่างที่ Insight อธิบายไม่ได้: {o}',
      ac_d_break: 'กำไรจากการดำเนินงานสะสม (ผลจริง − งบประมาณ) ตาม{dim}: ส่วนต่างมากที่สุดคือ {list} ส่วนต่างรวม {v}',
      ac_d_sga: 'ค่าใช้จ่ายขายและบริหารคือผลรวมของบัญชีค่าใช้จ่ายเหล่านี้: {accounts} กำไรจากการดำเนินงาน = กำไรขั้นต้น − ค่าใช้จ่ายขายและบริหาร ค่าใช้จ่ายที่สูงขึ้นจึงลดกำไร ยอดสะสม {a} เทียบงบประมาณ {b} ({v})',
      ac_d_point: '{id} {title}: ผลกระทบต่อกำไรจากการดำเนินงานสะสม {op} สาเหตุหลัก: {causes} แอคชัน: เสนอ {n} รายการ กำลังดำเนินการ {e} รายการ',
      ac_d_whatif: 'ถ้าหยุด {id} ตอนนี้ จะคงผลที่เกิดขึ้นแล้ว {r} และเสียคาดการณ์ของเดือนที่เหลือ {rem} คาดการณ์กำไรจากการดำเนินงานจะเปลี่ยนจาก {l0} เป็น {l1} (งบประมาณ {b})',
      ac_d_behind: 'ล่าช้ากว่าแผน:\n- {list}', ac_d_behind_none: 'ไม่มีแอคชันที่อนุมัติแล้วล่าช้ากว่าแผน ณ {m}',
      ac_d_fcst: 'คาดการณ์กำไรจากการดำเนินงานอยู่ที่ {l} เทียบงบประมาณ {b} ({v}) หากไม่มีแอคชันจะเป็น {base} แอคชันที่อนุมัติเพิ่ม {act} และปัจจัยเฉพาะ {fac}',
    },
    'zh-Hans': {
      ac_hist: '历史', ac_hist_offline: '在 Fabric 上登录后，会显示已保存的对话。', ac_hist_title: '已保存的对话（最新在前）', ac_hist_loading: '正在加载已保存的对话…', ac_hist_empty: '还没有已保存的对话。', ac_hist_error: '无法加载已保存的对话: {e}', ac_hist_delete: '删除对话', ac_hist_confirm: '从历史中删除此对话吗？', ac_save_failed: '对话未保存: {e}',
      ac_new: '新对话', ac_close: '关闭', ac_expand: '全屏', ac_restore: '退出全屏 (Esc)', ac_resize: '拖动以调整宽度（也可用方向键）', ac_context: '上下文', ac_ph: '询问此画面…（Ctrl+Enter 发送）',
      ac_hello: '可询问此画面上的数值及其背后的数据（科目、细分、洞察、行动、预测）。回答以上方的期间和组织为前提；AI只引用应用中的数值，不能修改数据。',
      ac_suggest: '推荐问题', ac_needs_key: '自由输入的问题需要API密钥。请尝试推荐问题，或在上方设置密钥。',
      ac_working: '正在查看数据…', ac_sources: '来源：', ac_open: '打开 {s}', ac_empty: 'AI 未返回回答，请重新提问。', ac_demo_tag: '演示用预设回答',
      ac_demo_note: '（根据应用数据生成的演示用预设回答。设置API密钥后可自由提问。）',
      ac_unverified: '请确认：{n} 不在AI查看的数据中。', ac_too_many: '此问题需要的步骤过多，请缩小问题范围。',
      ac_ytd: '累计', ac_def: '定义', ac_chart_var: '{m}：实际－预算', ac_sc_ACT: '实际', ac_sc_BUD: '预算', ac_sc_PY: '上年', ac_sc_FCST: '预测',
      ac_tool_get_screen_context: '画面', ac_tool_get_kpis: 'KPI', ac_tool_get_metric_definition: '指标定义', ac_tool_query_financials: 'BI查询',
      ac_tool_get_points: '洞察', ac_tool_get_actions: '行动', ac_tool_get_forecast: '预测', ac_tool_what_if_stop_action: '模拟', ac_tool_open_screen: '链接', ac_tool_get_company_documents: '公司文件', ac_tool_get_teams_messages: 'Teams 消息', ac_doc: '文件', ac_teams: 'Teams',
      ac_dim_org: '部门', ac_dim_customer: '客户', ac_above: '高于', ac_below: '低于', ac_progress: '进度', ac_outlook_vs_plan: '预测－计划',
      ac_s_op: '营业利润为什么与预算不同？', ac_s_break: '按{dim}分解营业利润差异', ac_s_sga: '销售及管理费用如何计算？',
      ac_s_point: '总结洞察 {id}', ac_s_whatif: '如果停止 {id} 会怎样？', ac_s_behind: '哪些行动落后于计划？', ac_s_fcst: '年末预测与预算差异的原因是什么？',
      ac_d_op: '营业利润累计 {a}，预算 {b}，差异 {v}（{dir}预算）。最大的洞察是 {pts}。洞察无法解释的差异：{o}。',
      ac_d_break: '按{dim}的营业利润累计（实际－预算）：差异最大的是 {list}。差异合计 {v}。',
      ac_d_sga: '销售及管理费用是以下费用科目的合计：{accounts}。营业利润＝毛利－销售及管理费用，因此费用增加会降低利润。累计 {a}，预算 {b}（{v}）。',
      ac_d_point: '{id} {title}：营业利润影响（累计）{op}。主要原因：{causes}。行动：提案 {n} 项，执行中 {e} 项。',
      ac_d_whatif: '如果现在停止 {id}，已实现的 {r} 保留，剩余月份的预测 {rem} 将消失。营业利润年末预测将从 {l0} 变为 {l1}（预算 {b}）。',
      ac_d_behind: '落后于计划：\n- {list}', ac_d_behind_none: '截至 {m}，没有落后于计划的已采纳行动。',
      ac_d_fcst: '营业利润年末预测为 {l}，预算 {b}（{v}）。无行动时的预测为 {base}；已采纳行动 {act}，个别因素 {fac}。',
    },
    'zh-Hant': {
      ac_hist: '歷史', ac_hist_offline: '在 Fabric 上登入後，會顯示已儲存的對話。', ac_hist_title: '已儲存的對話（最新在前）', ac_hist_loading: '正在載入已儲存的對話…', ac_hist_empty: '還沒有已儲存的對話。', ac_hist_error: '無法載入已儲存的對話: {e}', ac_hist_delete: '刪除對話', ac_hist_confirm: '從歷史中刪除此對話嗎？', ac_save_failed: '對話未儲存: {e}',
      ac_new: '新對話', ac_close: '關閉', ac_expand: '全螢幕', ac_restore: '結束全螢幕 (Esc)', ac_resize: '拖曳以調整寬度（也可用方向鍵）', ac_context: '情境', ac_ph: '詢問此畫面…（Ctrl+Enter 傳送）',
      ac_hello: '可詢問此畫面上的數值及其背後的資料（科目、細分、洞察、行動、預測）。回答以上方的期間與組織為前提；AI只引用應用程式中的數值，無法修改資料。',
      ac_suggest: '建議問題', ac_needs_key: '自由輸入的問題需要API金鑰。請嘗試建議問題，或在上方設定金鑰。',
      ac_working: '正在查看資料…', ac_sources: '來源：', ac_open: '開啟 {s}', ac_empty: 'AI 未傳回回答，請重新提問。', ac_demo_tag: '示範用預設回答',
      ac_demo_note: '（根據應用程式資料產生的示範用預設回答。設定API金鑰後即可自由提問。）',
      ac_unverified: '請確認：{n} 不在AI查看的資料中。', ac_too_many: '此問題需要的步驟過多，請縮小問題範圍。',
      ac_ytd: '累計', ac_def: '定義', ac_chart_var: '{m}：實際－預算', ac_sc_ACT: '實際', ac_sc_BUD: '預算', ac_sc_PY: '前一年', ac_sc_FCST: '預測',
      ac_tool_get_screen_context: '畫面', ac_tool_get_kpis: 'KPI', ac_tool_get_metric_definition: '指標定義', ac_tool_query_financials: 'BI查詢',
      ac_tool_get_points: '洞察', ac_tool_get_actions: '行動', ac_tool_get_forecast: '預測', ac_tool_what_if_stop_action: '模擬', ac_tool_open_screen: '連結', ac_tool_get_company_documents: '公司文件', ac_tool_get_teams_messages: 'Teams 訊息', ac_doc: '文件', ac_teams: 'Teams',
      ac_dim_org: '部門', ac_dim_customer: '客戶', ac_above: '高於', ac_below: '低於', ac_progress: '進度', ac_outlook_vs_plan: '預測－計畫',
      ac_s_op: '營業利益為什麼與預算不同？', ac_s_break: '按{dim}分解營業利益差異', ac_s_sga: '銷售及管理費用如何計算？',
      ac_s_point: '摘要洞察 {id}', ac_s_whatif: '如果停止 {id} 會怎樣？', ac_s_behind: '哪些行動落後於計畫？', ac_s_fcst: '年底預測與預算差異的原因是什麼？',
      ac_d_op: '營業利益累計 {a}，預算 {b}，差異 {v}（{dir}預算）。最大的洞察是 {pts}。洞察無法解釋的差異：{o}。',
      ac_d_break: '按{dim}的營業利益累計（實際－預算）：差異最大的是 {list}。差異合計 {v}。',
      ac_d_sga: '銷售及管理費用是以下費用科目的合計：{accounts}。營業利益＝毛利－銷售及管理費用，因此費用增加會降低利益。累計 {a}，預算 {b}（{v}）。',
      ac_d_point: '{id} {title}：營業利益影響（累計）{op}。主要原因：{causes}。行動：提案 {n} 項，執行中 {e} 項。',
      ac_d_whatif: '如果現在停止 {id}，已實現的 {r} 保留，剩餘月份的預測 {rem} 將消失。營業利益年底預測將從 {l0} 變為 {l1}（預算 {b}）。',
      ac_d_behind: '落後於計畫：\n- {list}', ac_d_behind_none: '截至 {m}，沒有落後於計畫的已採納行動。',
      ac_d_fcst: '營業利益年底預測為 {l}，預算 {b}（{v}）。無行動時的預測為 {base}；已採納行動 {act}，個別因素 {fac}。',
    },
    id: {
      ac_hist: 'Riwayat', ac_hist_offline: 'Obrolan tersimpan muncul saat aplikasi berjalan di Fabric dan Anda sudah masuk.', ac_hist_title: 'Obrolan tersimpan (terbaru dulu)', ac_hist_loading: 'Memuat obrolan tersimpan…', ac_hist_empty: 'Belum ada obrolan tersimpan.', ac_hist_error: 'Tidak dapat memuat obrolan tersimpan: {e}', ac_hist_delete: 'Hapus obrolan', ac_hist_confirm: 'Hapus obrolan ini dari riwayat?', ac_save_failed: 'Obrolan tidak tersimpan: {e}',
      ac_new: 'Obrolan baru', ac_close: 'Tutup', ac_expand: 'Layar penuh', ac_restore: 'Keluar layar penuh (Esc)', ac_resize: 'Seret untuk mengubah lebar (tombol panah juga bisa)', ac_context: 'Konteks', ac_ph: 'Tanya tentang layar ini… (Ctrl+Enter untuk mengirim)',
      ac_hello: 'Tanyakan angka di layar ini dan data di baliknya (akun, rincian, Insight, aksi, proyeksi). Jawaban memakai periode dan organisasi di atas; AI hanya mengutip angka dari aplikasi dan tidak dapat mengubah data.',
      ac_suggest: 'Contoh pertanyaan', ac_needs_key: 'Pertanyaan bebas memerlukan kunci API. Coba contoh pertanyaan, atau atur kunci di atas.',
      ac_working: 'Memeriksa data…', ac_sources: 'Sumber:', ac_open: 'Buka {s}', ac_empty: 'AI tidak mengembalikan jawaban. Silakan tanyakan lagi.', ac_demo_tag: 'jawaban demo yang sudah disiapkan',
      ac_demo_note: '(Jawaban demo yang disusun dari data aplikasi. Atur kunci API untuk mengajukan pertanyaan sendiri.)',
      ac_unverified: 'Periksa: {n} tidak ada di data yang dilihat AI.', ac_too_many: 'Pertanyaan ini memerlukan terlalu banyak langkah. Persempit pertanyaannya.',
      ac_ytd: 'YTD', ac_def: 'definisi', ac_chart_var: '{m}: aktual − anggaran', ac_sc_ACT: 'Aktual', ac_sc_BUD: 'Anggaran', ac_sc_PY: 'Tahun lalu', ac_sc_FCST: 'Proyeksi',
      ac_tool_get_screen_context: 'layar', ac_tool_get_kpis: 'KPI', ac_tool_get_metric_definition: 'definisi metrik', ac_tool_query_financials: 'kueri BI',
      ac_tool_get_points: 'Insight', ac_tool_get_actions: 'aksi', ac_tool_get_forecast: 'proyeksi', ac_tool_what_if_stop_action: 'simulasi', ac_tool_open_screen: 'tautan', ac_tool_get_company_documents: 'dokumen perusahaan', ac_tool_get_teams_messages: 'pesan Teams', ac_doc: 'Dokumen', ac_teams: 'Teams',
      ac_dim_org: 'departemen', ac_dim_customer: 'pelanggan', ac_above: 'di atas', ac_below: 'di bawah', ac_progress: 'progres', ac_outlook_vs_plan: 'proyeksi vs rencana',
      ac_s_op: 'Mengapa laba operasi berbeda dari anggaran?', ac_s_break: 'Rinci selisih laba operasi per {dim}', ac_s_sga: 'Bagaimana SG&A dihitung?',
      ac_s_point: 'Ringkas Insight {id}', ac_s_whatif: 'Bagaimana jika {id} dihentikan?', ac_s_behind: 'Aksi mana yang tertinggal dari rencana?', ac_s_fcst: 'Apa penyebab selisih proyeksi dengan anggaran?',
      ac_d_op: 'Laba operasi YTD {a} dibanding anggaran {b}, selisih {v} ({dir} anggaran). Insight terbesar: {pts}. Selisih yang tidak dijelaskan Insight: {o}.',
      ac_d_break: 'Laba operasi YTD (aktual − anggaran) per {dim}: selisih terbesar adalah {list}. Total selisih {v}.',
      ac_d_sga: 'SG&A adalah jumlah akun beban berikut: {accounts}. Laba operasi = laba kotor − SG&A, jadi SG&A yang lebih tinggi menurunkan laba. SG&A YTD {a} dibanding anggaran {b} ({v}).',
      ac_d_point: '{id} {title}: dampak laba operasi YTD {op}. Penyebab utama: {causes}. Aksi: {n} diusulkan, {e} berjalan.',
      ac_d_whatif: 'Jika {id} dihentikan sekarang, {r} yang sudah terealisasi tetap ada dan {rem} proyeksi bulan berikutnya hilang. Proyeksi laba operasi berubah dari {l0} menjadi {l1} (anggaran {b}).',
      ac_d_behind: 'Tertinggal dari rencana:\n- {list}', ac_d_behind_none: 'Tidak ada aksi yang diadopsi yang tertinggal dari rencana per {m}.',
      ac_d_fcst: 'Proyeksi laba operasi {l} dibanding anggaran {b} ({v}). Tanpa aksi proyeksinya {base}; aksi yang diadopsi menambah {act} dan faktor individual {fac}.',
    },
    vi: {
      ac_hist: 'Lịch sử', ac_hist_offline: 'Các cuộc trò chuyện đã lưu sẽ hiện khi ứng dụng chạy trên Fabric và bạn đã đăng nhập.', ac_hist_title: 'Cuộc trò chuyện đã lưu (mới nhất trước)', ac_hist_loading: 'Đang tải cuộc trò chuyện đã lưu…', ac_hist_empty: 'Chưa có cuộc trò chuyện nào được lưu.', ac_hist_error: 'Không tải được cuộc trò chuyện đã lưu: {e}', ac_hist_delete: 'Xóa cuộc trò chuyện', ac_hist_confirm: 'Xóa cuộc trò chuyện này khỏi lịch sử?', ac_save_failed: 'Chưa lưu được cuộc trò chuyện: {e}',
      ac_new: 'Trò chuyện mới', ac_close: 'Đóng', ac_expand: 'Toàn màn hình', ac_restore: 'Thoát toàn màn hình (Esc)', ac_resize: 'Kéo để đổi độ rộng (có thể dùng phím mũi tên)', ac_context: 'Ngữ cảnh', ac_ph: 'Hỏi về màn hình này… (Ctrl+Enter để gửi)',
      ac_hello: 'Hỏi về số liệu trên màn hình này và dữ liệu phía sau (tài khoản, phân tích chi tiết, Insight, hành động, dự báo). Câu trả lời dựa trên kỳ và tổ chức ở trên; AI chỉ trích dẫn số liệu của ứng dụng và không thể thay đổi dữ liệu.',
      ac_suggest: 'Câu hỏi gợi ý', ac_needs_key: 'Câu hỏi tự do cần khóa API. Hãy thử câu hỏi gợi ý hoặc đặt khóa ở trên.',
      ac_working: 'Đang xem dữ liệu…', ac_sources: 'Nguồn:', ac_open: 'Mở {s}', ac_empty: 'AI không trả về câu trả lời. Vui lòng hỏi lại.', ac_demo_tag: 'câu trả lời demo soạn sẵn',
      ac_demo_note: '(Câu trả lời demo soạn sẵn từ dữ liệu của ứng dụng. Đặt khóa API để tự đặt câu hỏi.)',
      ac_unverified: 'Kiểm tra: {n} không có trong dữ liệu AI đã xem.', ac_too_many: 'Câu hỏi cần quá nhiều bước. Hãy hỏi hẹp hơn.',
      ac_ytd: 'Lũy kế', ac_def: 'định nghĩa', ac_chart_var: '{m}: thực tế − ngân sách', ac_sc_ACT: 'Thực tế', ac_sc_BUD: 'Ngân sách', ac_sc_PY: 'Năm trước', ac_sc_FCST: 'Dự báo',
      ac_tool_get_screen_context: 'màn hình', ac_tool_get_kpis: 'KPI', ac_tool_get_metric_definition: 'định nghĩa chỉ số', ac_tool_query_financials: 'truy vấn BI',
      ac_tool_get_points: 'Insight', ac_tool_get_actions: 'hành động', ac_tool_get_forecast: 'dự báo', ac_tool_what_if_stop_action: 'mô phỏng', ac_tool_open_screen: 'liên kết', ac_tool_get_company_documents: 'tài liệu công ty', ac_tool_get_teams_messages: 'tin nhắn Teams', ac_doc: 'Tài liệu', ac_teams: 'Teams',
      ac_dim_org: 'phòng ban', ac_dim_customer: 'khách hàng', ac_above: 'cao hơn', ac_below: 'thấp hơn', ac_progress: 'tiến độ', ac_outlook_vs_plan: 'dự báo so với kế hoạch',
      ac_s_op: 'Vì sao lợi nhuận hoạt động khác ngân sách?', ac_s_break: 'Phân tích chênh lệch lợi nhuận hoạt động theo {dim}', ac_s_sga: 'Chi phí bán hàng và quản lý được tính thế nào?',
      ac_s_point: 'Tóm tắt Insight {id}', ac_s_whatif: 'Nếu dừng {id} thì sao?', ac_s_behind: 'Hành động nào chậm so với kế hoạch?', ac_s_fcst: 'Điều gì tạo ra chênh lệch giữa dự báo và ngân sách?',
      ac_d_op: 'Lợi nhuận hoạt động lũy kế là {a} so với ngân sách {b}, chênh lệch {v} ({dir} ngân sách). Các Insight lớn nhất: {pts}. Chênh lệch không được Insight giải thích: {o}.',
      ac_d_break: 'Lợi nhuận hoạt động lũy kế (thực tế − ngân sách) theo {dim}: chênh lệch lớn nhất là {list}. Tổng chênh lệch {v}.',
      ac_d_sga: 'Chi phí bán hàng và quản lý là tổng các tài khoản chi phí sau: {accounts}. Lợi nhuận hoạt động = lợi nhuận gộp − chi phí này, nên chi phí cao hơn làm giảm lợi nhuận. Lũy kế {a} so với ngân sách {b} ({v}).',
      ac_d_point: '{id} {title}: tác động lũy kế đến lợi nhuận hoạt động {op}. Nguyên nhân chính: {causes}. Hành động: {n} đề xuất, {e} đang thực hiện.',
      ac_d_whatif: 'Nếu dừng {id} ngay bây giờ, phần {r} đã thực hiện được giữ lại và mất {rem} dự báo của các tháng còn lại. Dự báo lợi nhuận hoạt động sẽ đổi từ {l0} thành {l1} (ngân sách {b}).',
      ac_d_behind: 'Chậm so với kế hoạch:\n- {list}', ac_d_behind_none: 'Không có hành động đã thông qua nào chậm so với kế hoạch tính đến {m}.',
      ac_d_fcst: 'Dự báo lợi nhuận hoạt động là {l} so với ngân sách {b} ({v}). Không có hành động, dự báo là {base}; hành động đã thông qua thêm {act} và yếu tố riêng {fac}.',
    },
  });
})();
