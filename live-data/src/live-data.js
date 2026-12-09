/*
 * AIMS live data bridge — bundled into mockup/js/live-data.js (see live-data/build.mjs).
 *
 * When the mockup runs on the Fabric app host (*.fabricapps.net), or with ?live=1, it:
 *   1. signs the user in with Fabric (embedded hand-off on load; a button for the popup flow),
 *   2. reads the financial tables from the semantic model "sm_aims" through the Rayfin connector
 *      (DAX, run as the signed-in user, so row-level security applies),
 *   3. puts them into window.MOCK_DB in place of the simulated copies and rebuilds the measures,
 *   4. starts the app. Insights, Actions, chats etc. stay simulated until the app database exists.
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
#aims-badge{position:fixed;left:10px;bottom:10px;z-index:9998;font:12px/1.4 system-ui,"Segoe UI",sans-serif;padding:4px 9px;border-radius:999px;background:#e2f3ef;color:#0b5e50;border:1px solid #9fd8c9;cursor:default}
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
  if (!b) { b = document.createElement('div'); b.id = 'aims-badge'; document.body.appendChild(b); }
  b.textContent = text; b.title = title; b.className = mock ? 'mock' : '';
}
const message = (e) => (e && e.message) || String(e || 'Unknown error');

/* ------------------------------------------------------------------ Rayfin client */
async function createClient() {
  const resolved = await resolveRayfinConfig({ apiUrl: DEFAULTS.apiUrl, publishableKey: DEFAULTS.publishableKey,
    workspaceId: DEFAULTS.workspaceId, itemId: DEFAULTS.itemId, portalUrl: DEFAULTS.portalUrl, tenantId: DEFAULTS.tenantId });
  const { baseUrl, publishableKey, runtimeConfig } = resolved;
  if (!baseUrl || !publishableKey) throw new Error('The Rayfin backend URL or publishable key is missing.');
  const client = RayfinClient.create({
    baseUrl, publishableKey, runtimeConfig,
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
async function loadTables(client, db) {
  const out = {};
  const queue = [...LIVE_TABLES];
  async function worker() {
    while (queue.length) {
      const table = queue.shift();
      out[table] = shapeRows(table, await query(client, table), db[table]);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return out;
}
/** A quick fingerprint so the badge can say whether the live numbers equal the simulated ones. */
function fingerprint(rows) {
  const n = rows.fact_financial.length;
  const sum = rows.fact_financial.reduce((a, r) => a + Number(r.amount || 0), 0);
  return { n, sum: Math.round(sum * 100) / 100 };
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
  };
  window.dispatchEvent(new Event('aims:api-ready'));
}

/* ------------------------------------------------------------------ boot */
async function loadLive(client, startApp) {
  exposeApi(client);
  show('Loading live data…', 'Reading the financial tables from the sm_aims semantic model.');
  const db = window.MOCK_DB;
  const before = fingerprint(db);
  const live = await loadTables(client, db);
  const after = fingerprint(live);
  for (const [table, rows] of Object.entries(live)) db[table] = rows;
  window.App.rebuild();
  const same = before.n === after.n && before.sum === after.sum;
  badge(`Data: live · sm_aims${same ? ' · matches mock' : ''}`,
    `Financial tables from the sm_aims semantic model (${LIVE_TABLES.length} tables, fact_financial ${after.n} rows, total ${after.sum}).\n` +
    `Insights, Actions and chats are still simulated.${same ? '' : `\nSimulated copy had ${before.n} rows, total ${before.sum}.`}`);
  hide();
  startApp();
  loadDocs(client);
}
function startMock(startApp, reason) {
  hide();
  badge('Data: simulated', reason ? `Live data not loaded: ${reason}` : 'Simulated data', true);
  startApp();
}

async function boot(startApp) {
  if (!isLiveHost()) { startApp(); return; }                 // local / GitHub Pages: unchanged behaviour
  let ctx;
  const fail = (title, e) => show(title, 'You can try again, or continue with the simulated data.', {
    error: message(e),
    buttons: [['Try again', () => location.reload(), true], ['Continue with simulated data', () => startMock(startApp, message(e))]],
  });
  try {
    show('Connecting…', 'Signing in with your Fabric account.');
    ctx = await createClient();
    // Embedded in Fabric: hand-off without a popup. Best-effort, resolves to null when it cannot sign in.
    const session = await initEmbeddedAuth(ctx.client.auth, ctx.fabricOptions);
    if (session) { await loadLive(ctx.client, startApp); return; }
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
        try { await loadLive(ctx.client, startApp); } catch (e) { fail('Could not load live data', e); }
      }, true],
      ['Continue with simulated data', () => startMock(startApp, 'not signed in')],
    ],
  });
}

window.AimsLive = { boot, isLiveHost, LIVE_TABLES };
