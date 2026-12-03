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
