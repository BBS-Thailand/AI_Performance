/* A-01 AI Insights (home) — README §3.1 */
(function () {
  'use strict';
  const A = window.App;
  const METRICS = ['REV', 'GP', 'SGA', 'OP'];
  const filters = { type: '', status: '', org: '' };

  function kpiCard(k) {
    const { t, esc, fmt, fmtSigned } = A;
    if (!k.applicable) {
      return `<div class="kpi na"><div class="label">${esc(t(k.metric))}</div><div class="value">${esc(t('na'))}</div><div class="sub faint">&nbsp;</div></div>`;
    }
    const cls = A.tone(k.metric, k.variance);
    const fav = cls === 'good' ? t('favorable') : cls === 'bad' ? t('unfavorable') : '';
    return `<div class="kpi"><div class="label">${esc(t(k.metric))} · ${esc(t('actual'))}</div>
      <div class="value">${fmt(k.actual)}<span class="unit">${esc(t('jpy_m'))}</span></div>
      <div class="sub"><span class="pill ${cls}">${fmtSigned(k.variance)}</span><span class="muted">${esc(t('vs_budget'))} (${fmt(k.budget)})</span>
      ${fav ? `<span class="${cls} small">${esc(fav)}</span>` : ''}</div></div>`;
  }

  function sortedRows() {
    const M = A.M, s = A.state;
    let rows = M.pointsFor(s.orgId, s.periodId);
    if (filters.type) rows = rows.filter((r) => r.point.point_type === filters.type);
    if (filters.status) rows = rows.filter((r) => r.point.status === filters.status);
    if (filters.org) rows = rows.filter((r) => r.orgs.includes(filters.org));
    return rows.sort(M.byPointNo);
  }

  function render() {
    const { t, esc, fmtSigned, M, state } = A;
    const kpis = METRICS.map((m) => M.kpi(state.orgId, state.periodId, m));
    const applicable = Object.fromEntries(kpis.map((k) => [k.metric, k.applicable]));
    const all = M.pointsFor(state.orgId, state.periodId);
    const rows = sortedRows();
    const filtered = filters.type || filters.status || filters.org;
    // The Point table shows the selected month only (concept slide 38: "Unit: JPY M (June)"); KPI cards stay YTD.
    const other = M.otherVariance(state.orgId, state.periodId, all, 'month');
    const monthVar = Object.fromEntries(METRICS.map((m) => [m, M.varianceMonth(state.orgId, state.periodId, m)]));
    const mon = A.monthLabel(state.periodId);
    const summary = A.db.ai_comment.find((c) => c.comment_type === 'A01_SUMMARY' && c.org_id === state.orgId && c.as_of_period_id === state.periodId && c.is_current);
    const run = summary && A.db.ai_run.find((r) => r.run_id === summary.run_id);
    const pointOrgs = [...new Set(all.flatMap((r) => r.orgs))];
    const notRun = A.aiMode() && !A.aiAnalysed(state.periodId);

    // Rows are in Insight number order. The grey number in the overall column is the rank by absolute overall impact over
    // all Points in scope, so filtering keeps each Point's rank.
    const rank = new Map(all.slice().sort((a, b) => Math.abs(b.overall) - Math.abs(a.overall)).map((r, i) => [r.point.point_id, i + 1]));
    const scopeOrgs = M.leafOrgs(state.orgId);
    const dash = '<span class="faint">—</span>';
    const pair = (m, a, b) => `<span class="${A.tone(m, a)}">${fmtSigned(a)}</span><span class="faint"> / </span><span class="${A.tone(m, b)}">${b === null ? '–' : fmtSigned(b)}</span>`;
    const cell = (r, m) => (applicable[m] ? `<td class="num ${A.tone(m, r.monthImpacts[m])}">${fmtSigned(r.monthImpacts[m] ?? 0)}</td>` : `<td class="num faint">${esc(t('na'))}</td>`);
    const subCell = (r, m) => {
      if (!applicable[m]) return '<td></td>';
      if (r.isNew || r.vsInit[m] === null) return `<td class="num">${dash}</td>`;
      return `<td class="num">${pair(m, r.vsInit[m], r.vsPrev[m])}</td>`;
    };
    const chips = (r) => scopeOrgs.map((o) => `<span class="org-chip ${r.orgs.includes(o) ? 'on' : ''}" title="${esc(A.orgName(o))}">${esc(M.org(o).org_code)}</span>`).join('');
    const effect = (label, v, has) => `<span class="muted">${esc(label)}</span> ${has ? fmtSigned(v) : dash}`;
    const body = rows.map((r) => {
      const p = r.point;
      const subLabel = r.isNew
        ? t('raised_new', { month: A.monthLabel(r.raisedPeriodId) })
        : t('vs_init_last', { month: A.monthLabel(r.raisedPeriodId) });
      return `<tr class="main-row" tabindex="0" data-point="${p.point_id}">
          <td><span class="id">${p.point_id}</span></td>
          <td><span class="tag ${p.point_type === 'ISSUE' ? 'issue' : 'opp'}">${esc(t(p.point_type === 'ISSUE' ? 'issue' : 'opportunity'))}</span></td>
          <td>${A.pointTitle(p)}</td>
          <td class="chips">${chips(r)}</td>
          ${METRICS.map((m) => cell(r, m)).join('')}
          <td class="num overall ${r.overall < 0 ? 'bad' : 'good'}"><span class="rank">${rank.get(p.point_id)}</span>${fmtSigned(r.overall)}</td>
          <td>${r.isNew ? `<span class="tag st-new">${esc(t('new_point'))}</span>` : esc(t('st_' + p.status))}</td>
          <td class="nowrap">${esc(t('actions_count', { n: r.proposalCount, e: r.executingCount }))}</td>
          <td class="num nowrap">${effect(t('plan_lbl'), r.plannedEffect, r.executingCount > 0)}</td>
        </tr>
        <tr class="sub-row ${r.isNew ? 'is-new' : ''}" data-point-sub="${p.point_id}">
          <td colspan="2"></td><td class="sub-label">└ ${esc(subLabel)}</td><td></td>
          ${METRICS.map((m) => subCell(r, m)).join('')}
          <td class="num">${r.isNew || r.overallVsInit === null ? dash : pair('OP', r.overallVsInit, r.overallVsPrev)}</td>
          <td colspan="2"></td>
          <td class="num nowrap">${effect(t('actual_lbl'), r.actualEffect, r.executingCount > 0)}</td></tr>`;
    }).join('');
    const sumPlan = M.r2(all.reduce((s, r) => s + r.plannedEffect, 0));
    const sumActual = M.r2(all.reduce((s, r) => s + r.actualEffect, 0));
    const otherRow = filtered ? '' : `<tr class="other-row"><td colspan="4" title="${esc(t('other_note'))}">${esc(t('other_unidentified'))} <span class="small">— ${esc(t('other_note'))}</span></td>
      ${METRICS.map((m) => (applicable[m] ? `<td class="num">${fmtSigned(other[m])}</td>` : '<td></td>')).join('')}<td class="num">${dash}</td><td colspan="3"></td></tr>
      <tr class="other-row total-row"><td colspan="4">${esc(t('units_total'))} (= ${esc(t('month_budget_var', { month: mon }))})</td>
      ${METRICS.map((m) => (applicable[m] ? `<td class="num ${A.tone(m, monthVar[m])}">${fmtSigned(monthVar[m])}</td>` : '<td></td>')).join('')}
      <td class="num">${dash}</td><td colspan="2"></td>
      <td class="num nowrap" title="${esc(t('plan_lbl'))} / ${esc(t('actual_lbl'))}">${fmtSigned(sumPlan)} / ${fmtSigned(sumActual)}</td></tr>`;
    const opt = (v, label, cur) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;

    return `
      <div class="page-head">
        <h1>A-01 ${esc(t('scr_A01'))}</h1>
        <span class="scope">${esc(A.ytdLabel())} · ${esc(A.orgName(state.orgId))} · ${esc(t('jpy_m'))}</span>
        <div class="actions"><button class="btn primary" data-go="A03">${esc(t('action_board'))} (A-03)</button></div>
      </div>
      <div class="grid k4" style="margin-bottom:14px">${kpis.map(kpiCard).join('')}</div>
      <div class="card">
        <h2>${esc(t('ai_summary'))} <span class="tag ai">${esc(t('ai_generated'))}</span></h2>
        <div class="ai-box">${summary ? A.aiText(summary.comment_id) : `<span class="muted">${notRun ? esc(t('ai_not_run', { month: mon })) : '–'}</span>`}
          ${run ? `<div class="meta">${esc(t('source_ref', { src: `${run.run_id} · ${run.source_load_id} · model ${run.model_name}`, period: A.periodLabel(run.as_of_period_id) }))}</div>` : ''}</div>
      </div>
      <div class="card">
        <h2>${esc(t('points'))} <span class="right hint">${esc(t('sort_note'))} · ${esc(t('dblclick_hint'))}</span></h2>
        <div class="filters">
          <label class="muted small">${esc(t('type'))}</label>
          <select data-filter="type">${opt('', t('filter_all'), filters.type)}${opt('ISSUE', t('issue'), filters.type)}${opt('OPPORTUNITY', t('opportunity'), filters.type)}</select>
          <label class="muted small">${esc(t('status'))}</label>
          <select data-filter="status">${opt('', t('filter_all'), filters.status)}${['OPEN', 'IN_ACTION', 'RESOLVED', 'CLOSED'].map((s) => opt(s, t('st_' + s), filters.status)).join('')}</select>
          <label class="muted small">${esc(t('orgs'))}</label>
          <select data-filter="org">${opt('', t('filter_all'), filters.org)}${pointOrgs.map((o) => opt(o, A.orgName(o), filters.org)).join('')}</select>
        </div>
        <div class="table-wrap"><table class="grid-table">
          <thead>
            <tr><th rowspan="2">${esc(t('point_id'))}</th><th rowspan="2">${esc(t('type'))}</th><th rowspan="2">${esc(t('description'))}</th><th rowspan="2">${esc(t('orgs'))}</th>
              <th colspan="4" class="group-head">${esc(t('month_impact', { month: mon }))} (${esc(t('jpy_m'))})</th>
              <th class="num" rowspan="2">${esc(t('overall_impact'))}<br><span class="small">${esc(t('annual_op_impact'))}</span></th>
              <th rowspan="2">${esc(t('status'))}</th><th rowspan="2">${esc(t('actions'))}</th>
              <th class="num" rowspan="2">${esc(t('action_effect'))}<br><span class="small">${esc(t('action_effect_sub'))}</span></th></tr>
            <tr>${METRICS.map((m) => `<th class="num">${esc(t(m))}</th>`).join('')}</tr>
          </thead>
          <tbody>${body || `<tr><td colspan="12" class="muted">${esc(t(notRun ? 'ai_not_run' : 'no_points', { month: mon }))}</td></tr>`}${otherRow}</tbody>
        </table></div>
        <p class="hint" style="margin-top:8px">${esc(t('sub_row_hint'))}</p>
      </div>`;
  }

  function mount(root) {
    const open = (id) => A.go('A02', { pointId: id, order: sortedRows().map((r) => r.point.point_id) });
    root.querySelectorAll('tr.main-row').forEach((tr) => {
      tr.addEventListener('dblclick', () => open(tr.dataset.point));
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(tr.dataset.point); });
    });
    root.querySelectorAll('[data-filter]').forEach((sel) => sel.addEventListener('change', () => { filters[sel.dataset.filter] = sel.value; A.render(); }));
    root.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => A.go(b.dataset.go)));
  }

  A.SCREENS.A01 = { render, mount };

  I18N.add({
    en: { ai_not_run: 'No AI analysis for {month} yet. The AI analyses each month after closing.',
      ai_mode_note: 'AI analysis mode: figures from Fabric; Insights, causes, summaries and proposed Actions are written by the AI. Decisions (Adopt, Reject, Hold) are saved and shared by everyone; chats and forecast versions start empty.' },
    ja: { ai_not_run: '{month}のAI分析はまだありません。AIは月次締め後に分析します。',
      ai_mode_note: 'AI分析モード：数値はFabricから、インサイト・原因・サマリー・施策案はAIが作成。判断（採用・不採用・保留）は保存され、全員で共有されます。チャット・着地見込バージョンは空から始まります。' },
    th: { ai_not_run: 'ยังไม่มีผลวิเคราะห์ AI ของ {month} AI จะวิเคราะห์หลังปิดงบแต่ละเดือน',
      ai_mode_note: 'โหมด AI analysis: ตัวเลขจาก Fabric ส่วน Insight สาเหตุ สรุป และแอคชันที่เสนอเขียนโดย AI การตัดสินใจ (อนุมัติ ปฏิเสธ พักไว้) ถูกบันทึกและทุกคนเห็นเหมือนกัน แชทและเวอร์ชันคาดการณ์เริ่มต้นว่าง' },
    'zh-Hans': { ai_not_run: '{month}尚无AI分析。AI在每月结账后进行分析。',
      ai_mode_note: 'AI分析模式：数据来自Fabric；洞察、原因、摘要和建议行动由AI撰写。决策（采纳、不采纳、保留）会保存并由所有人共享；聊天和预测版本从空开始。' },
    'zh-Hant': { ai_not_run: '{month}尚無AI分析。AI於每月結帳後進行分析。',
      ai_mode_note: 'AI分析模式：數據來自Fabric；洞察、原因、摘要和建議行動由AI撰寫。決策（採納、不採納、保留）會儲存並由所有人共享；聊天和預測版本從空開始。' },
    id: { ai_not_run: 'Belum ada analisis AI untuk {month}. AI menganalisis setiap bulan setelah tutup buku.',
      ai_mode_note: 'Mode analisis AI: angka dari Fabric; Insight, penyebab, ringkasan, dan usulan tindakan ditulis oleh AI. Keputusan (Terima, Tolak, Tunda) disimpan dan sama untuk semua pengguna; obrolan dan versi prakiraan dimulai kosong.' },
    vi: { ai_not_run: 'Chưa có phân tích AI cho {month}. AI phân tích mỗi tháng sau khi khóa sổ.',
      ai_mode_note: 'Chế độ phân tích AI: số liệu từ Fabric; Insight, nguyên nhân, tóm tắt và hành động đề xuất do AI viết. Quyết định (Chấp nhận, Từ chối, Tạm hoãn) được lưu và dùng chung cho mọi người; trò chuyện và phiên bản dự báo bắt đầu trống.' },
  });
})();
