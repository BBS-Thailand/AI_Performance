/* Token usage — records every Claude call and draws the usage bar in the C-01 AI chat.
 * Usage is stored in the Fabric SQL database through the app functions (rayfin/functions), which
 * live-data.js exposes as window.AimsLive.api once the user is signed in on the Fabric app host.
 * Anywhere else (local files, simulated data) there is no API: nothing is recorded and the bar is hidden.
 * Phase B: on the Fabric app host Claude is called through the askClaude function, which checks the quota and records
 * each call itself (those calls carry recorded=true and are not sent again). The quota check here is advisory only. */
(function () {
  'use strict';
  const A = window.App;
  const t = (...x) => A.t(...x);

  const state = { summary: null, error: '', loading: false };
  const api = () => (window.AimsLive && window.AimsLive.api) || null;
  const available = () => !!api();

  /** One Claude response → the usage row the functions store. */
  function callFrom(msg, model) {
    const u = (msg && msg.usage) || {};
    return {
      model: msg && msg.model ? msg.model : model,
      requestId: msg && msg.id ? msg.id : undefined,
      inputTokens: u.input_tokens || 0,
      outputTokens: u.output_tokens || 0,
      cacheWriteTokens: u.cache_creation_input_tokens || 0,
      cacheReadTokens: u.cache_read_input_tokens || 0,
    };
  }

  function set(summary) {
    state.summary = summary;
    state.error = '';
    paint();
  }

  async function refresh() {
    if (!available() || state.loading) return;
    state.loading = true;
    try { set(await api().getUsage()); } catch (e) { state.error = e.message || String(e); paint(); }
    state.loading = false;
  }

  /** Records calls that are not saved with a C-01 chat turn (C-03 Action chat, translation, failed C-01 turns). */
  async function record(feature, calls) {
    const fresh = (calls || []).filter((c) => c && !c.recorded); // askClaude already stored the others
    if (!available() || !fresh.length) return;
    try { set(await api().recordUsage(feature, fresh)); } catch (e) { console.warn('Token usage not recorded:', e); }
  }

  const overLimit = () => !!(state.summary && state.summary.limit != null && state.summary.used >= state.summary.limit);

  function barHtml() {
    if (!available()) return '';
    const { esc } = A;
    const s = state.summary;
    if (!s) return `<div class="usage-bar" data-usage-bar><span class="hint">${esc(state.error ? t('us_error', { e: state.error }) : t('us_loading'))}</span></div>`;
    const n = (v) => Number(v).toLocaleString(I18N.locale());
    const month = new Date(s.periodStart).toLocaleDateString(I18N.locale(), { year: 'numeric', month: 'short', timeZone: 'UTC' });
    if (s.limit == null) {
      return `<div class="usage-bar" data-usage-bar><div class="usage-line"><b>${esc(t('us_title', { m: month }))}</b>
        <span>${esc(t('us_used_nolimit', { u: n(s.used) }))}</span></div>
        <div class="hint">${esc(t('us_mine', { u: n(s.myUsed) }))}</div></div>`;
    }
    const pct = s.limit > 0 ? Math.min(100, (s.used / s.limit) * 100) : 100;
    const cls = pct >= 100 ? 'over' : pct >= 80 ? 'warn' : '';
    const left = Math.max(0, s.limit - s.used);
    return `<div class="usage-bar ${cls}" data-usage-bar>
      <div class="usage-line"><b>${esc(t('us_title', { m: month }))}</b>
        <span>${esc(t('us_used', { u: n(s.used), l: n(s.limit), p: pct.toFixed(pct < 10 ? 1 : 0) }))}</span></div>
      <div class="usage-track" role="progressbar" aria-valuemin="0" aria-valuemax="${s.limit}" aria-valuenow="${Math.min(s.used, s.limit)}"
        aria-label="${esc(t('us_title', { m: month }))}"><div class="usage-fill" style="width:${pct}%"></div></div>
      <div class="hint">${esc(pct >= 100 ? t('us_over') : t('us_left', { r: n(left) }))} · ${esc(t('us_mine', { u: n(s.myUsed) }))}</div>
    </div>`;
  }

  /** Redraw every bar on the page in place (keeps the chat panel's scroll and draft). */
  function paint() {
    document.querySelectorAll('[data-usage-bar]').forEach((el) => {
      const html = barHtml();
      if (!html) { el.remove(); return; }
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      el.replaceWith(tmp.firstElementChild);
    });
  }

  window.addEventListener('aims:api-ready', () => { refresh(); });

  A.Usage = { available, callFrom, set, refresh, record, overLimit, barHtml, get summary() { return state.summary; } };

  I18N.add({
    en: {
      us_title: 'Tokens · {m}', us_used: '{u} / {l} ({p}%)', us_used_nolimit: '{u} used (no limit set)', us_left: '{r} left',
      us_over: 'Monthly limit reached', us_mine: 'you: {u}', us_loading: 'Loading token usage…', us_error: 'Token usage unavailable: {e}',
      us_blocked: 'The monthly token limit has been reached. Ask your administrator to raise it.',
    },
    ja: {
      us_title: 'トークン · {m}', us_used: '{u} / {l}（{p}%）', us_used_nolimit: '{u} 使用（上限なし）', us_left: '残り {r}',
      us_over: '月間上限に達しました', us_mine: 'あなた: {u}', us_loading: 'トークン使用量を読み込み中…', us_error: 'トークン使用量を取得できません: {e}',
      us_blocked: '月間トークン上限に達しました。管理者に上限の引き上げを依頼してください。',
    },
    th: {
      us_title: 'Token · {m}', us_used: '{u} / {l} ({p}%)', us_used_nolimit: 'ใช้ไป {u} (ไม่ได้ตั้งโควตา)', us_left: 'เหลือ {r}',
      us_over: 'ใช้ครบโควตาของเดือนนี้แล้ว', us_mine: 'ของคุณ: {u}', us_loading: 'กำลังโหลดยอดการใช้ token…', us_error: 'โหลดยอดการใช้ token ไม่ได้: {e}',
      us_blocked: 'ใช้ token ครบโควตาของเดือนนี้แล้ว กรุณาติดต่อผู้ดูแลระบบเพื่อเพิ่มโควตา',
    },
    'zh-Hans': {
      us_title: 'Token · {m}', us_used: '{u} / {l}（{p}%）', us_used_nolimit: '已用 {u}（未设上限）', us_left: '剩余 {r}',
      us_over: '已达到本月上限', us_mine: '您: {u}', us_loading: '正在加载 Token 用量…', us_error: '无法获取 Token 用量: {e}',
      us_blocked: '已达到本月 Token 上限。请联系管理员提高上限。',
    },
    'zh-Hant': {
      us_title: 'Token · {m}', us_used: '{u} / {l}（{p}%）', us_used_nolimit: '已用 {u}（未設上限）', us_left: '剩餘 {r}',
      us_over: '已達本月上限', us_mine: '您: {u}', us_loading: '正在載入 Token 用量…', us_error: '無法取得 Token 用量: {e}',
      us_blocked: '已達本月 Token 上限。請聯絡管理員提高上限。',
    },
    id: {
      us_title: 'Token · {m}', us_used: '{u} / {l} ({p}%)', us_used_nolimit: '{u} terpakai (tanpa batas)', us_left: 'sisa {r}',
      us_over: 'Batas bulanan tercapai', us_mine: 'Anda: {u}', us_loading: 'Memuat penggunaan token…', us_error: 'Penggunaan token tidak tersedia: {e}',
      us_blocked: 'Batas token bulanan telah tercapai. Minta administrator untuk menaikkannya.',
    },
    vi: {
      us_title: 'Token · {m}', us_used: '{u} / {l} ({p}%)', us_used_nolimit: 'Đã dùng {u} (không giới hạn)', us_left: 'còn {r}',
      us_over: 'Đã đạt giới hạn tháng', us_mine: 'bạn: {u}', us_loading: 'Đang tải mức dùng token…', us_error: 'Không lấy được mức dùng token: {e}',
      us_blocked: 'Đã đạt giới hạn token của tháng. Hãy nhờ quản trị viên tăng giới hạn.',
    },
  });
})();
