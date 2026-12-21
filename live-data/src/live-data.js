/*
 * AIMS live data bridge — bundled into mockup/js/live-data.js (see live-data/build.mjs).
 *
 * When the mockup runs on the Fabric app host (*.fabricapps.net), or with ?live=1, it:
 *   1. signs the user in with Fabric (embedded hand-off on load; a button for the popup flow),
 *   2. asks which data to use:
 *      - AI analysis: reads the financial tables and the AI output of notebook 04 (Insights, causes, summaries) from the
 *        semantic model "sm_aims" through the Rayfin connector (DAX, run as the signed-in user, so row-level security
 *        applies), puts them into window.MOCK_DB, empties the simulated Actions, chats, Factors and forecast versions
 *        (they belong to the simulated Insights), replays the Action decisions saved in the app database (Fabric SQL,
 *        through the Rayfin functions) and loads the company documents and Teams messages for the AI chat;
 *      - Simulated: the mock data exactly as on GitHub Pages (token usage and chat history still work when signed in),
 *   3. starts the app. window.AimsLive.mode is 'ai' or 'simulated'.
 * Anywhere else (local files, GitHub Pages) the app starts straight away on the simulated data.
 * If anything fails, the error is shown and the user can continue on the simulated data.
 */
import { RayfinClient, resolveRayfinConfig } from '@microsoft/rayfin-client';
import { browserSession } from '@microsoft/rayfin-auth';
import { ensureSignedInWithFabric, initEmbeddedAuth } from '@microsoft/rayfin-auth-provider-fabric';
import { connectorsService } from '@microsoft/rayfin-connectors';
import { fabricSemanticModel } from '@microsoft/rayfin-connector-fabric-semanticmodel';
import { functionsService } from '@microsoft/rayfin-functions';
import { connectorConfig as smAimsConfig } from '../../rayfin/connectors/sm_aims/schema.ts';

/** Tables read from sm_aims (the gold tables the screens use). Everything else stays simulated. */
const LIVE_TABLES = [
  'dim_organization', 'dim_organization_text', 'dim_fiscal_period', 'dim_metric', 'dim_account',
  'account_metric_map', 'dim_customer', 'dim_product', 'dim_scenario', 'org_metric_applicability',
  'fact_financial', 'fact_baseline_forecast', 'ml_model_run', 'ml_driver_sensitivity', 'ml_forecast_range',
  'dim_forecast_driver',
];
const ROW_LIMIT = 200000;            // guard: a larger result fails with 'overflow' instead of truncating silently
const PARALLEL = 4;

/** AI output written by notebook 04 (fabric/notebooks/04_ai_monthly_analysis.ipynb) and added to sm_aims. */
const AI_TABLES = ['ai_run', 'app_point', 'app_point_impact_snapshot', 'app_point_cause', 'ai_comment', 'ai_comment_text',
  'app_action', 'app_action_target_metric', 'app_action_effect_monthly', 'app_action_measurement'];
/** Added later than the others: an older sm_aims without them still loads (the Actions then start empty). */
const AI_TABLES_OPTIONAL = ['app_action', 'app_action_target_metric', 'app_action_effect_monthly', 'app_action_measurement'];
/** Simulated tables that hang off the simulated Insights and Actions. In the AI analysis mode they start empty, so nothing
 * simulated mixes with the real analysis. The Actions themselves are proposed by the AI (notebook 04, AI_TABLES); decisions
 * on them are saved in the app database and replayed on start (loadDecisions). */
const EMPTY_IN_AI_MODE = [
  'app_action_decision', 'app_action_factor_exclusion', 'app_action_progress', 'app_chat_thread', 'app_chat_message', 'app_chat_message_text',
  'app_chat_participant', 'app_chat_read', 'app_notification', 'app_audit_event', 'app_factor', 'app_factor_amount',
  'app_factor_org', 'app_forecast_factor_selection', 'app_forecast_version', 'app_forecast_version_action',
  'app_forecast_version_line', 'app_forecast_version_monthly',
];
const MODE_KEY = 'aims.dataMode';
/** The choice is kept for the browser tab: when Fabric reloads the app (e.g. while a new version is deployed or the
 * session is refreshed), it opens straight in the chosen data instead of asking again. */
const SESSION_KEY = 'aims.dataMode.tab';

/* Fallback connection values from rayfin/.deployments.json at build time (all public: the publishable key is
 * designed for browser code). The deployed rayfin.config.json, when present, overrides them. */
// eslint-disable-next-line no-undef
const DEFAULTS = __RAYFIN_DEFAULTS__;

const isLiveHost = () => /\.fabricapps\.net$/i.test(location.hostname) || new URLSearchParams(location.search).get('live') === '1';

/* ------------------------------------------------------------------ status UI (no framework) */
const css = `
#aims-live{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(15,25,35,.55);font:14px/1.5 system-ui,"Segoe UI",sans-serif}
#aims-live .box{background:#fff;color:#142330;max-width:460px;width:calc(100% - 32px);border-radius:10px;padding:22px;box-shadow:0 10px 30px rgba(0,0,0,.25);display:grid;gap:12px}
#aims-live h2{margin:0;font-size:17px}#aims-live p{margin:0}#aims-live .err{color:#b3263a;white-space:pre-wrap;word-break:break-word}
#aims-live .row{display:flex;gap:8px;flex-wrap:wrap}#aims-live button{font:inherit;padding:7px 14px;border-radius:6px;border:1px solid #c5ced6;background:#fff;cursor:pointer}
#aims-live button.primary{background:#0f6cbd;border-color:#0f6cbd;color:#fff}
#aims-badge{position:fixed;left:10px;bottom:10px;z-index:9998;font:12px/1.4 system-ui,"Segoe UI",sans-serif;padding:4px 9px;border-radius:999px;background:#e2f3ef;color:#0b5e50;border:1px solid #9fd8c9;cursor:pointer}
#aims-badge.mock{background:#fbefe1;color:#8a4a0c;border-color:#efc999}`;
function ui() {
  let el = document.getElementById('aims-live');
  if (!el) {
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    el = document.createElement('div'); el.id = 'aims-live'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  return el;
}
function show(title, message, { error, buttons = [] } = {}) {
  const el = ui();
  el.innerHTML = '<div class="box"><h2></h2><p class="msg"></p><p class="err" role="alert"></p><div class="row"></div></div>';
  el.querySelector('h2').textContent = title;
  el.querySelector('.msg').textContent = message || '';
  const err = el.querySelector('.err');
  if (error) err.textContent = error; else err.remove();
  const row = el.querySelector('.row');
  buttons.forEach(([label, onClick, primary]) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    if (primary) b.className = 'primary';
    b.addEventListener('click', onClick); row.appendChild(b);
  });
  if (!buttons.length) row.remove();
}
function hide() { document.getElementById('aims-live')?.remove(); }
function badge(text, title, mock) {
  let b = document.getElementById('aims-badge');
  if (!b) {
    b = document.createElement('div'); b.id = 'aims-badge'; document.body.appendChild(b);
    // Click: choose the data again (the choice is otherwise kept for this browser tab, see SESSION_KEY)
    b.addEventListener('click', () => {
      if (!window.AimsLive.mode || !confirm('Choose the data again (AI analysis or Simulated)? The page reloads.')) return;
      try { sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* storage unavailable */ }
      location.reload();
    });
  }
  b.textContent = text; b.title = title + (window.AimsLive && window.AimsLive.mode ? '\n\nClick to choose the data again.' : ''); b.className = mock ? 'mock' : '';
}
const message = (e) => (e && e.message) || String(e || 'Unknown error');

/* ------------------------------------------------------------------ Rayfin client */
/**
 * Local testing only: on localhost / 127.0.0.1, `?live=1&functions=http://localhost:7071` sends the app-function calls to
 * the local Functions host started by `npx rayfin dev functions apply` instead of the deployed app. Ignored on any
 * other host, so the deployed app always uses its own functions.
 */
function localFunctionsUrl() {
  if (!/^(localhost|127\.0\.0\.1)$/i.test(location.hostname)) return undefined;
  const u = new URLSearchParams(location.search).get('functions');
  return u && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}\/?$/i.test(u) ? u.replace(/\/$/, '') : undefined;
}

async function createClient() {
  const resolved = await resolveRayfinConfig({ apiUrl: DEFAULTS.apiUrl, publishableKey: DEFAULTS.publishableKey,
    workspaceId: DEFAULTS.workspaceId, itemId: DEFAULTS.itemId, portalUrl: DEFAULTS.portalUrl, tenantId: DEFAULTS.tenantId });
  const { baseUrl, publishableKey, runtimeConfig } = resolved;
  if (!baseUrl || !publishableKey) throw new Error('The Rayfin backend URL or publishable key is missing.');
  const functionsBaseUrl = localFunctionsUrl();
  if (functionsBaseUrl) console.info(`App functions: local host ${functionsBaseUrl} (testing)`);
  const client = RayfinClient.create({
    baseUrl, publishableKey, runtimeConfig, functionsBaseUrl,
    auth: browserSession(),
    services: {
      connectors: connectorsService({
        configs: { sm_aims: smAimsConfig },
        runtime: { sm_aims: fabricSemanticModel() },
      }),
      // App functions (rayfin/functions): token usage and C-01 chat history in the Fabric SQL database.
      functions: functionsService(),
    },
  });
  const fabricOptions = {
    workspaceId: runtimeConfig.workspaceId || DEFAULTS.workspaceId,
    projectId: runtimeConfig.itemId || DEFAULTS.itemId,
    fabricPortalUrl: (runtimeConfig.portalUrl || DEFAULTS.portalUrl || 'https://app.fabric.microsoft.com').replace(/\/$/, ''),
    returnOrigin: window.location.origin,
  };
  return { client, fabricOptions };
}

/* ------------------------------------------------------------------ queries */
function toValue(v) {
  if (typeof v === 'bigint') return Number(v);
  return v === undefined ? null : v;
}
/** Make a live row look like the simulated row it replaces (same keys, dates as YYYY-MM-DD). */
function shapeRows(table, result, template) {
  const names = result.table.columns.map((c) => c.name.replace(/^.*\[(.*)\]$/, '$1'));
  const sample = template && template[0] ? template[0] : {};
  return result.table.rows.map((row) => {
    const o = {};
    names.forEach((n, i) => {
      let v = toValue(row[i]);
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T00:00:00/.test(v) && /^\d{4}-\d{2}-\d{2}$/.test(String(sample[n] ?? ''))) v = v.slice(0, 10);
      // Timestamps come back as 2027-07-04T01:00:00.000 (UTC, no zone); the simulated data uses 2027-07-04T01:00:00Z.
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v) && /Z$/.test(String(sample[n] ?? ''))) v = `${v.replace(/\.0+$/, '')}Z`;
      if (v instanceof Date) v = /^\d{4}-\d{2}-\d{2}$/.test(String(sample[n] ?? '')) ? v.toISOString().slice(0, 10) : v.toISOString();
      o[n] = v;
    });
    return o;
  });
}
async function query(client, table) {
  const result = await client.connectors.sm_aims.executeQuery({ query: `EVALUATE '${table}'`, resultSetRowCountLimit: ROW_LIMIT });
  if (result.status !== 'success') {
    const err = result.error || {};
    throw new Error(`${table}: ${err.message || 'query failed'}${err.category ? ` (${err.category})` : ''}${err.recoveryHint ? `\n${err.recoveryHint}` : ''}`);
  }
  return result;
}
async function loadTables(client, db, tables) {
  const out = {};
  const queue = [...tables];
  async function worker() {
    while (queue.length) {
      const table = queue.shift();
      out[table] = shapeRows(table, await query(client, table), db[table]);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return out;
}

/* ------------------------------------------------------------------ company documents */
/** Loads doc_content (SharePoint documents, notebook 03) for the AI chat, without holding up the app.
 * Replaces the simulated copy (data/mock-docs.js); a failure leaves an error the chat tool reports. */
async function loadDocs(client) {
  const simulated = (window.AIMS_DOCS && window.AIMS_DOCS.rows) || [];
  window.AIMS_DOCS = { source: 'live', loading: true, rows: [] };
  try {
    window.AIMS_DOCS = { source: 'live', rows: shapeRows('doc_content', await query(client, 'doc_content'), simulated) };
  } catch (e) {
    window.AIMS_DOCS = { source: 'live', rows: [], error: `${message(e)} (is the doc_content table in the sm_aims semantic model?)` };
    console.warn('Company documents not loaded:', e);
  }
}

/* ------------------------------------------------------------------ Teams messages */
/** Loads teams_message and teams_conversation (Teams chats, notebook 05) for the AI chat, without holding up the app.
 * Replaces the simulated copy (data/mock-teams.js); a failure leaves an error the chat tool reports. */
async function loadTeams(client) {
  const simulated = window.AIMS_TEAMS || {};
  window.AIMS_TEAMS = { source: 'live', loading: true, messages: [], conversations: [] };
  try {
    const [messages, conversations] = await Promise.all([query(client, 'teams_message'), query(client, 'teams_conversation')]);
    window.AIMS_TEAMS = {
      source: 'live',
      messages: shapeRows('teams_message', messages, simulated.messages),
      conversations: shapeRows('teams_conversation', conversations, simulated.conversations),
    };
  } catch (e) {
    window.AIMS_TEAMS = { source: 'live', messages: [], conversations: [],
      error: `${message(e)} (are the teams_message and teams_conversation tables in the sm_aims semantic model? See docs/teams-chats.md)` };
    console.warn('Teams messages not loaded:', e);
  }
}

/* ------------------------------------------------------------------ app functions */
/** Exposes the app functions to the plain-script app (window.AimsLive.api) once the user is signed in. */
function exposeApi(client) {
  const f = client.functions;
  window.AimsLive.api = {
    getUsage: () => f.getUsage.invoke(),
    recordUsage: (feature, calls) => f.recordUsage.invoke({ feature, calls }),
    saveChatTurn: (turn) => f.saveChatTurn.invoke({ turn }),
    listChatThreads: () => f.listChatThreads.invoke(),
    getChatThread: (threadId) => f.getChatThread.invoke({ threadId }),
    deleteChatThread: (threadId) => f.deleteChatThread.invoke({ threadId }),
    // One Claude call with the app's key (Phase B); see mockup/js/chat.js callClaude.
    askClaude: (request) => f.askClaude.invoke({ request }),
    // Action decisions in the AI analysis mode (docs/action-decisions.md); see mockup/js/app.js decide.
    saveActionDecision: (input) => f.saveActionDecision.invoke({ input }),
    listActionDecisions: (runIds) => f.listActionDecisions.invoke({ runIds }),
  };
  window.dispatchEvent(new Event('aims:api-ready'));
}

/* ------------------------------------------------------------------ Action decisions */
/** Replays the decisions saved in the app database on the AI-proposed Actions (before the app starts, so the Action Board
 * is right on the first screen). Returns a line for the data badge; a failure is reported there and the app still starts. */
async function loadDecisions(client, actions) {
  const runIds = [...new Set(actions.map((a) => a.run_id).filter(Boolean))];
  if (!runIds.length) return 'Saved decisions: none (no AI-proposed Actions).';
  try {
    const list = await client.functions.listActionDecisions.invoke({ runIds });
    const { applied, skipped } = window.App.replayDecisions(list);
    return `Saved decisions: ${applied} applied${skipped ? `, ${skipped} skipped (other AI run or unknown Action)` : ''}.`;
  } catch (e) {
    console.warn('Saved decisions not loaded:', e);
    return `Saved decisions not loaded: ${message(e)}\n(Decisions made now stay in the page only. Is fabric/sql/002_action_decisions.sql run in ` +
      'the app database and are the functions deployed? See docs/action-decisions.md)';
  }
}

/* ------------------------------------------------------------------ boot */
const remember = (mode) => {
  try { localStorage.setItem(MODE_KEY, mode); sessionStorage.setItem(SESSION_KEY, mode); } catch (e) { /* storage unavailable */ }
};
const tabMode = () => { try { return sessionStorage.getItem(SESSION_KEY); } catch (e) { return null; } };

async function loadAi(client, startApp) {
  exposeApi(client);
  show('Loading AI analysis…', 'Reading the financial tables and the AI analysis from the sm_aims semantic model.');
  const db = window.MOCK_DB;
  const missing = [];   // optional AI tables that could not be read (shown in the badge, so a missing table is visible)
  let live;
  try {
    live = await loadTables(client, db, [...LIVE_TABLES, ...AI_TABLES.filter((t) => !AI_TABLES_OPTIONAL.includes(t))]);
    for (const t of AI_TABLES_OPTIONAL) {
      try { Object.assign(live, await loadTables(client, db, [t])); } catch (e) { live[t] = []; missing.push(`${t}: ${message(e)}`); }
    }
  } catch (e) {
    const ai = AI_TABLES.some((t) => message(e).startsWith(`${t}:`));
    throw new Error(message(e) + (ai ? '\n(Are the AI tables in sm_aims? Run notebook 04 to the end; its last step adds them.)' : ''));
  }
  for (const [table, rows] of Object.entries(live)) db[table] = rows;
  EMPTY_IN_AI_MODE.forEach((t) => { db[t] = []; });
  window.AimsLive.mode = 'ai';
  window.App.rebuild();
  show('Loading AI analysis…', 'Reading the saved Action decisions from the app database.');
  const decisions = await loadDecisions(client, live.app_action);
  const runs = live.ai_run.filter((r) => r.status === 'SUCCEEDED').sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
  const periods = [...new Set(runs.map((r) => r.as_of_period_id))].sort();
  badge(`Data: AI analysis · sm_aims`,
    `Financial tables and AI analysis from the sm_aims semantic model (fact_financial ${live.fact_financial.length} rows).\n` +
    (runs.length ? `AI analysis available for: ${periods.join(', ')} (latest run ${runs[0].run_id}, model ${runs[0].model_name}).` : 'No successful AI run yet: run notebook 04.') +
    `\nAI-proposed Actions: ${live.app_action.length}. ${decisions}\nChats, Factors and forecast versions start empty in this mode.` +
    (missing.length ? `\nNot loaded:\n${missing.join('\n')}` : ''));
  hide();
  startApp();
  loadDocs(client);
  loadTeams(client);
}
function startSimulated(startApp, { client, reason } = {}) {
  if (client) exposeApi(client);           // token usage and chat history work in both modes
  window.AimsLive.mode = 'simulated';
  hide();
  badge('Data: simulated', reason ? `Simulated data (${reason})` : 'Simulated data (mock files, as on GitHub Pages)', true);
  startApp();
}
/** Signed in: let the user pick the data. AI analysis is always the first, highlighted choice.
 * Already chosen in this tab: open that data directly. */
function choose(client, startApp, fail) {
  const kept = tabMode();
  const forget = () => { try { sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* storage unavailable */ } };
  if (kept === 'ai') { loadAi(client, startApp).catch((e) => { forget(); fail('Could not load the AI analysis', e); }); return; }
  if (kept === 'simulated') { startSimulated(startApp, { client }); return; }
  const ai = ['AI analysis', async () => {
    remember('ai');
    try { await loadAi(client, startApp); } catch (e) { forget(); fail('Could not load the AI analysis', e); }
  }, true];
  const sim = ['Simulated data', () => { remember('simulated'); startSimulated(startApp, { client }); }, false];
  show('Which data?', 'AI analysis: your company figures, analysed by AI. '
    + 'Simulated: demo data with sample Insights, Actions and chats.', { buttons: [ai, sim] });
}

async function boot(startApp) {
  if (!isLiveHost()) { startApp(); return; }                 // local / GitHub Pages: unchanged behaviour
  let ctx;
  const fail = (title, e) => show(title, 'You can try again, or continue with the simulated data.', {
    error: message(e),
    buttons: [['Try again', () => location.reload(), true],
      ['Continue with simulated data', () => startSimulated(startApp, { client: ctx && ctx.client, reason: message(e) })]],
  });
  try {
    show('Connecting…', 'Signing in with your Fabric account.');
    ctx = await createClient();
    // Embedded in Fabric: hand-off without a popup. Best-effort, resolves to null when it cannot sign in.
    const session = await initEmbeddedAuth(ctx.client.auth, ctx.fabricOptions);
    if (session) { choose(ctx.client, startApp, fail); return; }
  } catch (e) {
    fail('Could not connect', e); return;
  }
  // Standalone tab (or embedded sign-in failed): sign in on a click, so the popup is not blocked.
  show('Sign in to load live data', 'Sign in with your Fabric account to read the numbers from the semantic model.', {
    buttons: [
      ['Sign in with Fabric', async () => {
        try {
          show('Signing in…', 'Complete the sign-in in the Fabric tab that opened.');
          await ensureSignedInWithFabric(ctx.client.auth, ctx.fabricOptions);
        } catch (e) { fail('Sign-in failed', e); return; }
        choose(ctx.client, startApp, fail);
      }, true],
      ['Continue with simulated data', () => startSimulated(startApp, { reason: 'not signed in' })],
    ],
  });
}

window.AimsLive = { boot, isLiveHost, LIVE_TABLES, AI_TABLES, mode: null };
