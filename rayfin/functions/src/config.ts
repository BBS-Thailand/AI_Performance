/**
 * Where the app database lives: the Fabric SQL database that holds token_usage, token_quota and the AI chat tables
 * (created by fabric/sql/001_token_usage_and_ai_chat.sql).
 *
 * Fill both values from the SQL database in Fabric: Settings → Connection strings, or the item's
 * properties.serverFqdn and properties.databaseName in the Fabric REST API. Neither value is secret.
 *
 * The functions connect as the app identity (the owner of the Fabric app item), which needs read and write
 * access to this database. See docs/token-usage.md.
 */
export const SQL_SERVER = 'lquv6eqnvt2ehmpl7wsj2y347e-ion72ep4soaejoeq2iszxebvue.database.fabric.microsoft.com,1433';
export const SQL_DATABASE = 'ai_usage_db-3d21dcb7-bfe3-48c0-9710-a55b5bd370d4';

/** Most chat threads listed in the history menu. */
export const THREAD_LIST_LIMIT = 30;

/* askClaude (Phase B): limits on what the browser may ask the app's Claude key to do. */
/** Models the app may call; keep in step with PROVIDERS in mockup/js/chat.js. */
export const AI_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
/** Most output tokens per call (the chat asks for 1,024–2,048). */
export const AI_MAX_TOKENS = 4096;
/** Most characters in one request (system prompt + conversation + tools). */
export const AI_MAX_REQUEST_CHARS = 1_500_000;
/** How long one Claude call may take. Fabric stops a function call after 250 seconds. */
export const AI_TIMEOUT_MS = 200_000;
