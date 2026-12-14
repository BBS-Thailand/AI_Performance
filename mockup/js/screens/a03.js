/* A-03 Action Board — README §3.5, concept slide 43 */
(function () {
  'use strict';
  const A = window.App;
  const METRICS = ['REV', 'GP', 'SGA', 'OP'];
  const BUCKETS = ['EFFECTIVE', 'ON_TRACK', 'DELAYED', 'AT_RISK', 'COMPLETED']; // calculated status (M.actionStatus)
  const ui = A.boardUi;

  /** Metric the effect columns use: OP when selected (slide 43), otherwise the first selected Metric. */
  const effectMetric = () => (ui.metrics.includes('OP') ? 'OP' : METRICS.find((m) => ui.metrics.includes(m)));
  const rangeList = () => A.M.boardActions(A.state.orgId, A.state.periodId, ui.range === 'HIST')
    .sort((a, b) => a.action_id.localeCompare(b.action_id));
  const related = (list, metrics) => list.filter((a) => A.M.actionTargets(a.action_id).some((m) => metrics.includes(m)));

  function metricCard(m, list) {
    const { t, esc, fmtSigned, M, state } = A;
    if (!M.isApplicable(state.orgId, m)) {
      return `<div class="kpi na mcard"><div class="label">☐ ${esc(t(m))}</div><div class="sub faint">${esc(t('na'))}</div></div>`;
    }
    const rel = related(list, [m]);
    const plan = M.r2(rel.reduce((s, a) => s + M.actionTotals(a.action_id, state.periodId, m).planAnnual, 0));
    const act = M.r2(rel.reduce((s, a) => s + M.actionTotals(a.action_id, state.periodId, m).actualToDate, 0));
    const on = ui.metrics.includes(m);
    return `<button class="kpi mcard selectable ${on ? 'on' : ''}" data-metric="${m}" aria-pressed="${on}">
      <div class="label"><b>${on ? '☑' : '☐'} ${esc(t(m))} (${rel.length})</b></div>
      <div class="sub">${esc(t('card_plan_actual', { p: fmtSigned(plan), a: fmtSigned(act) }))} <span class="faint">(${esc(t('jpy_m'))})</span></div></button>`;
  }

  /** Apr–Mar term bar with the selected month as a red dotted line (slide 43 ⑦). */
  function periodBar(a, bucket) {
    const { M, state } = A;
    const fyP = M.fyPeriods(M.period(state.periodId).fiscal_year);
    const s = Math.max(0, fyP.indexOf(Math.max(a.start_period_id, fyP[0])));
    const eRaw = fyP.indexOf(Math.min(a.end_period_id, fyP[11]));
    const e = eRaw < 0 ? 11 : eRaw;
    const cur = fyP.indexOf(state.periodId);
    const notStarted = a.start_period_id > state.periodId;
    const cls = notStarted ? 'b-wait' : 'b-' + bucket;
    const title = `${A.periodLabel(a.start_period_id)} – ${A.periodLabel(a.end_period_id)}`;
    return `<div class="pbar" title="${A.esc(title)}"><i class="${cls}" style="left:${(s / 12) * 100}%;width:${((e - s + 1) / 12) * 100}%"></i>
      <b style="left:${((cur + 0.5) / 12) * 100}%"></b></div>`;
  }

  const statusTag = (st) => `<span class="tag ps-${st}">${A.esc(A.t('ps_' + st))}</span>`;
  function judgment(a, bucket) {
    const { t, esc } = A;
    const tag = statusTag(bucket);
    const chat = A.M.chatUnread(a.action_id, A.state.userId);
    const chatBtn = chat ? `<button class="chat-ind ${chat.unread ? 'unread' : ''}" data-chat="${a.action_id}" title="${esc(t('chat_unread'))}">💬${chat.unread ? `<b>${chat.unread}</b>` : ''}</button>` : '';
    return `${tag} ${chatBtn}`;
  }

  function render() {
    const { t, esc, fmt, fmtSigned, M, state } = A;
    ui.metrics = ui.metrics.filter((m) => M.isApplicable(state.orgId, m));
    if (!ui.metrics.length) ui.metrics = ['OP'];
    const em = effectMetric();
    const all = rangeList();
    const rel = related(all, ui.metrics);
    const buckets = new Map(rel.map((a) => [a.action_id, M.actionBucket(a, state.periodId)]));
    const counts = Object.fromEntries(BUCKETS.map((b) => [b, rel.filter((a) => buckets.get(a.action_id) === b).length]));
    const shown = ui.status ? rel.filter((a) => buckets.get(a.action_id) === ui.status) : rel;
    const pct = (v) => `${v}%`;
    const pctOfPlan = (act, ptd) => (Math.abs(ptd) > 0.0001 ? `${Math.round((act / ptd) * 100)}%` : '–');

    const seg = (key, n, label) => `<button class="cnt ${ui.status === key ? 'on' : ''} cnt-${key || 'ALL'}" data-status="${key}">${esc(label)} <b>${n}</b></button>`;
    const countsLine = [seg('', rel.length, t('cnt_ALL')), ...BUCKETS.map((b) => seg(b, counts[b], t('cnt_' + b)))].join('<span class="cnt-sep">|</span>');

    const tot = { plan: 0, actual: 0, ptd: 0, outlook: 0, mom: 0, vs: 0 };
    const body = shown.map((a) => {
      const tt = M.actionTotals(a.action_id, state.periodId, em);
      const bucket = buckets.get(a.action_id);
      const excl = [...new Set(M.actionExclusions(a.action_id).map((x) => x.factor_id))];
      tot.plan += tt.planAnnual; tot.actual += tt.actualToDate; tot.ptd += tt.planToDate; tot.outlook += tt.outlookFY; tot.mom += tt.momActual; tot.vs += tt.outlookVsPlan;
      const hasActual = M.effectRows(a.action_id, em).some((r) => r.period_id <= state.periodId && r.actual_effect !== null && r.actual_effect !== 0);
      const p = M.progressPct(a.action_id, state.periodId);
      return `<tr class="main-row" tabindex="0" data-action="${a.action_id}">
          <td><span class="id">${a.action_id}</span>${state.orgId !== a.owner_org_id ? `<div class="faint small">${esc(A.orgName(a.owner_org_id))}</div>` : ''}</td>
          <td>${A.actionName(a)}</td>
          <td><span class="id">${a.point_id}</span></td>
          <td class="pcell">${periodBar(a, bucket)}</td>
          <td class="num prog"><button class="prog-link" data-prog="${a.action_id}" title="${esc(t('prog_calc_open'))}" aria-label="${esc(t('prog_calc_open'))} ${a.action_id}">${pct(p)} <span class="prog-i" aria-hidden="true">ⓘ</span></button>
</td>
          <td class="num">${fmt(tt.planAnnual)}</td>
          <td class="num">${hasActual ? fmt(tt.actualToDate, 2) : '<span class="faint">—</span>'}</td>
          <td class="num ptd">${fmt(tt.planToDate, 2)}</td>
          <td class="num ptd"><b>${pctOfPlan(tt.actualToDate, tt.planToDate)}</b></td>
          <td class="num"><b>${fmt(tt.outlookFY, 2)}</b></td>
          <td>${excl.length ? excl.map((x) => `<span class="tag warn">${esc(t('factor_excluded', { id: x }))}</span>`).join(' ') : '<span class="faint">—</span>'}</td>
          <td class="nowrap jcell">${judgment(a, bucket)}</td>
        </tr>
        <tr class="sub-row" data-action-sub="${a.action_id}">
          <td></td><td class="sub-label">└ ${esc(t('sub_mom_init'))}</td><td colspan="4"></td>
          <td class="num ${A.tone(em, tt.momActual)}">${hasActual || tt.momActual ? fmtSigned(tt.momActual, 2) : '<span class="faint">—</span>'}</td>
          <td class="ptd"></td><td class="ptd"></td>
          <td class="num ${A.tone(em, tt.outlookVsPlan)}">${fmtSigned(tt.outlookVsPlan, 2)}</td><td colspan="2"></td></tr>`;
    }).join('');
    const totalRows = shown.length ? `<tr class="other-row total-row"><td colspan="5">${esc(t('units_total'))} (${shown.length})</td>
        <td class="num">${fmt(M.r2(tot.plan))}</td><td class="num">${fmt(M.r2(tot.actual), 2)}</td>
        <td class="num ptd">${fmt(M.r2(tot.ptd), 2)}</td><td class="num ptd">${pctOfPlan(tot.actual, tot.ptd)}</td><td class="num"><b>${fmt(M.r2(tot.outlook), 2)}</b></td><td colspan="2"></td></tr>
      <tr class="other-row"><td colspan="6" class="sub-label">└ ${esc(t('sub_mom_init'))}</td>
        <td class="num ${A.tone(em, tot.mom)}">${fmtSigned(M.r2(tot.mom), 2)}</td><td class="ptd"></td><td class="ptd"></td><td class="num ${A.tone(em, tot.vs)}">${fmtSigned(M.r2(tot.vs), 2)}</td><td colspan="2"></td></tr>` : '';
    const metricsTxt = ui.metrics.map((m) => t(m)).join(t('and_sep'));
    const opt = (v, label) => `<option value="${v}" ${ui.range === v ? 'selected' : ''}>${esc(label)}</option>`;

    return `
      <div class="page-head">
        <h1>A-03 ${esc(t('scr_A03'))}</h1>
        <span class="scope">${esc(A.periodLabel(state.periodId))} · ${esc(A.orgName(state.orgId))} · ${esc(t('jpy_m'))}</span>
        <div class="actions">
          <button class="btn" data-go="A01">◀ ${esc(t('scr_A01'))}</button>
          <div class="seg tabs"><button class="seg-btn on" aria-pressed="true">${esc(t('tab_list'))}</button><button class="seg-btn" data-go="A04">${esc(t('tab_effect'))} (A-04)</button></div>
        </div>
      </div>
      <div class="board-bar">
        <div class="counts">${countsLine}</div>
        <div class="spacer"></div>
        <label class="muted small" for="b-range">${esc(t('show_range'))}</label>
        <select id="b-range">${opt('EXEC', t('range_EXEC'))}${opt('HIST', t('range_HIST'))}</select>
      </div>
      <div class="grid k4 mcards" style="margin-bottom:12px">${METRICS.map((m) => metricCard(m, all)).join('')}</div>
      <div class="card">
        <h2>▼ ${esc(t('selected_line', { metrics: metricsTxt, metric: t(em) }))} <span class="right hint">${esc(t('dbl_a05'))}</span></h2>
        <div class="table-wrap"><table class="grid-table board">
          <thead><tr><th>${esc(t('action_id'))}</th><th>${esc(t('action_name'))}</th><th>${esc(t('col_point'))}</th>
            <th class="pcell">${esc(t('col_period'))}</th><th class="num">${esc(t('progress'))}</th><th class="num">${esc(t('plan_lbl'))}</th>
            <th class="num">${esc(t('actual_lbl'))}</th><th class="num ptd">${esc(t('col_plan_to_date'))}</th><th class="num ptd">${esc(t('col_pct_of_plan'))}</th>
            <th class="num">${esc(t('col_outlook'))}</th><th>${esc(t('col_factors'))}</th><th>${esc(t('col_status'))}</th></tr></thead>
          <tbody>${body || `<tr><td colspan="12" class="muted">${esc(t('no_adopted_actions'))}</td></tr>`}${totalRows}</tbody>
        </table></div>
        <p class="hint" style="margin-top:8px">${esc(t('board_note'))}${ui.range === 'HIST' && !ui.status && em ? ' ' + esc(t('board_total_note')) : ''}</p>
      </div>`;
  }

  /* ------------------------------------------------- progress calculation */
  /**
   * Read-only explanation of one Action's progress and status: progress = actual ÷ whole-Action plan; status = actual ÷
   * plan to date (M.actionStatus); the AI line is the latest AI assessment, with its month. Everything is visible here.
   */
  function progressDialog(actionId) {
    const { t, esc, fmt, M, state } = A;
    const a = M.action(actionId);
    const c = M.progressCalc(actionId, state.periodId);
    const prog = M.actionProgress(actionId, state.periodId);
    const st = M.actionStatus(actionId, state.periodId);
    const meas = M.actionMeasurement(actionId);
    const exclIds = [...new Set(M.actionExclusions(actionId).map((x) => x.factor_id))];
    const mon = A.monthLabel(state.periodId);
    const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
    // Bar: whole track = plan for the whole Action; dark = measured actual; light + marker = plan due to date.
    const share = (v) => (c.planTerm ? Math.max(0, Math.min(100, (v / c.planTerm) * 100)) : 0);
    const due = share(c.planToDate);
    const dueLabel = due > 80 ? '' : `<div class="pc-due-lbl" style="left:${due}%;${due < 12 ? '' : 'transform:translateX(-50%);'}"><b>${fmt(c.planToDate, 2)}</b><br>${esc(t('pc_due_by', { m: mon }))}</div>`;
    const gap = M.r2(c.actualToDate - c.planToDate);
    const gapTxt = gap < 0 ? t('pc_short', { x: fmt(-gap, 2) }) : gap > 0 ? t('pc_ahead', { x: fmt(gap, 2) }) : t('pc_on_plan');
    const head = st === 'NOT_STARTED' ? t('pc_starts', { m: A.periodLabel(a.start_period_id) })
      : c.planToDate > 0 ? t('pc_vs_due', { p: Math.round((c.actualToDate / c.planToDate) * 100), m: mon }) : t('pc_nothing_due', { m: mon });
    const ai = prog && prog.comment_id
      ? `${A.aiText(prog.comment_id)}<div class="pc-ai-src">${esc(t('pc_ai_src', { m: A.periodLabel(prog.period_id) }))}</div>`
      : `<span class="muted">${esc(t('pc_ai_none'))}</span>`;
    // Months down; a "to date" row after the latest closed month, then the whole Action.
    const lastClosed = c.months.filter((r) => r.closed).slice(-1)[0];
    const months = c.months.map((r) => `<tr class="${r.closed ? '' : 'faint'}"><td>${esc(A.monthLabel(r.period_id))}</td><td class="num">${fmt(r.plan, 2)}</td>
        <td class="num">${r.closed && r.actual !== null ? fmt(r.actual, 2) : '–'}</td></tr>${lastClosed && r.period_id === lastClosed.period_id
      ? `<tr class="todate-row"><td>${esc(t('pc_to_date'))}</td><td class="num">${fmt(c.planToDate, 2)}</td><td class="num">${fmt(c.actualToDate, 2)}</td></tr>` : ''}`).join('');
    const source = meas ? [
      row(esc(t('prog_calc_mode')), esc(meas.measurement_mode === 'PROXY' ? t('prog_calc_mode_PROXY') : t('prog_calc_mode_DIRECT'))),
      row(esc(t('prog_calc_tables')), `<code>${esc(meas.source_tables || '–')}</code>${meas.source_filter ? ` <span class="small muted">${esc(meas.source_filter)}</span>` : ''}`),
      row(esc(t('prog_calc_baseline')), esc(meas.baseline_method || '–')),
      row(esc(t('prog_calc_formula')), esc(meas.formula || '–')),
      meas.proxy_indicator ? row(esc(t('prog_calc_proxy')), `${esc(meas.proxy_indicator)}${meas.proxy_reliability ? ` · ${esc(meas.proxy_reliability)}` : ''}`) : '',
      exclIds.length ? row(esc(t('col_factors')), exclIds.map((x) => `<span class="tag warn">${esc(t('factor_excluded', { id: x }))}</span>`).join(' ')) : '',
    ].join('') : row(esc(t('prog_calc_tables')), `<span class="muted">${esc(t('prog_calc_no_meas'))}</span>`);
    A.openModal(`
      <header><h3>${esc(t('prog_calc_title'))} · <span class="id">${a.action_id}</span></h3>
        <span class="muted small">${A.actionName(a)} · ${esc(A.orgName(a.owner_org_id))} · ${esc(t('prog_calc_asof', { m: A.periodLabel(state.periodId) }))} · ${esc(t('jpy_m'))} (${esc(t('OP'))})</span>
        <button class="btn ghost x" data-close>×</button></header>
      <div class="body pc">
        <div class="pc-left">
          <div><div class="muted small">${esc(t('progress'))}</div>
            <div class="pc-big"><b>${c.pct}%</b> <span>${t('pc_of_target', { a: `<b>${fmt(c.actualToDate, 2)}</b>`, b: `<b>${fmt(c.planTerm, 2)}</b>` })}</span></div></div>
          <div class="pc-bar-wrap">
            <div class="pc-bar"><i class="due" style="width:${due}%"></i><i class="act" style="width:${share(c.actualToDate)}%"></i><b style="left:${due}%"></b></div>
            <div class="pc-bar-lbl">${dueLabel}<div class="pc-end-lbl"><b>${fmt(c.planTerm, 2)}</b><br>${esc(t('pc_target'))}</div></div>
            <div class="pc-legend"><span><i class="act"></i>${esc(t('pc_leg_actual', { a: fmt(c.actualToDate, 2) }))}</span><span><i class="due"></i>${esc(t('pc_leg_due'))}</span></div>
          </div>
          <div class="pc-status st-${st}">
            <div class="pc-st-head">${statusTag(st)} <b>${esc(head)}</b></div>
            ${st === 'NOT_STARTED' ? '' : `<div>${esc(t('pc_due_line', { d: fmt(c.planToDate, 2), a: fmt(c.actualToDate, 2), g: gapTxt }))}</div>`}
            <div class="small muted">${esc(t('pc_rule'))}</div>
            <div class="pc-ai"><span class="pc-ai-tag">AI</span><div>${ai}</div></div>
          </div>
          <div class="pc-h">${esc(t('prog_calc_source_h'))}</div>
          <dl class="kv pc-src">${source}</dl>
        </div>
        <div class="pc-right"><div class="pc-h" style="border:0;padding:0 0 6px">${esc(t('pc_months_h'))}</div><table class="grid-table compact pc-months">
          <thead><tr><th>${esc(t('prog_calc_month'))}</th><th class="num">${esc(t('plan_lbl'))}</th><th class="num">${esc(t('prog_calc_actual'))}</th></tr></thead>
          <tbody>${months}<tr class="total-row"><td>${esc(t('pc_whole'))}</td><td class="num">${fmt(c.planTerm, 2)}</td><td class="num">${fmt(c.actualToDate, 2)}</td></tr></tbody>
        </table></div>
      </div>
      <footer><span class="left hint">${esc(t('prog_calc_note'))}</span><button class="btn primary" data-close>${esc(t('close'))}</button></footer>`, {
      cls: 'pc-modal',
    });
  }

  function mount(root) {
    root.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => A.go(b.dataset.go)));
    root.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => { ui.status = b.dataset.status === ui.status ? '' : b.dataset.status; A.render(); }));
    root.querySelector('#b-range').addEventListener('change', (e) => { ui.range = e.target.value; A.render(); });
    root.querySelectorAll('[data-metric]').forEach((b) => b.addEventListener('click', () => {
      const m = b.dataset.metric;
      if (ui.metrics.includes(m)) { if (ui.metrics.length > 1) ui.metrics = ui.metrics.filter((x) => x !== m); }
      else ui.metrics = METRICS.filter((x) => x === m || ui.metrics.includes(x));
      ui.metric = effectMetric(); // A-04 opens on the Metric whose effect the list shows
      A.render();
    }));
    root.querySelectorAll('tr.main-row').forEach((tr) => {
      const open = () => A.go('A05', { actionId: tr.dataset.action });
      tr.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) open(); });
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.target.closest('button')) open(); });
    });
    root.querySelectorAll('[data-prog]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); progressDialog(b.dataset.prog); }));
    root.querySelectorAll('[data-chat]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); A.go('C03', { actionId: b.dataset.chat }); }));
  }

  A.SCREENS.A03 = { render, mount };
})();
