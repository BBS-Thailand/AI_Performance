/**
 * AIMS app functions: token usage and C-01 AI chat history, stored in the Fabric SQL database (see config.ts).
 *
 * Phase A: the browser still calls Claude itself and sends the usage numbers here afterwards. The numbers are
 * therefore only as trustworthy as the browser; Phase B moves the Claude call into a function.
 *
 * Every function connects as the app identity, so each one filters by the caller (ctx.user.id) itself:
 * a user only ever reads or changes their own chat threads.
 */
import { UserDataFunctions, AudienceType, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import sql from 'mssql';
import { SQL_SERVER, SQL_DATABASE, THREAD_LIST_LIMIT } from './config.js';

const udf = new UserDataFunctions();

type Ctx = RayfinContext<Record<string, any>, AudienceType.Sql>;

/* ------------------------------------------------------------------ types shared with the browser */

/** One Claude API call: the `usage` block of the response plus its id. */
export type UsageCall = {
  model: string;
  requestId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
};

/** This month's usage for the usage bar. `limit` is null when no quota is set. */
export type UsageSummary = {
  used: number;
  limit: number | null;
  myUsed: number;
  periodStart: string;
};

export type ChatTurnInput = {
  threadId?: string;      // empty for the first question of a new chat
  question: string;
  answer: string;
  context: string;        // JSON
  sources: string;        // JSON
  apiMessages: string;    // JSON: the conversation sent to Claude, kept to continue the chat later
  model: string;
  calls: UsageCall[];
};

export type ChatTurnResult = { threadId: string; messageId: number; usage: UsageSummary };

export type ChatThreadItem = { threadId: string; title: string; lastMessageAt: string };

export type ChatMessageItem = {
  messageId: number;
  role: string;
  content: string;
  context: string;
  sources: string;
  apiMessages: string;
  model: string;
  createdAt: string;
};

/* ------------------------------------------------------------------ helpers */

const FEATURES = ['ai_chat', 'action_chat', 'translate'];
const MAX_TEXT = 200_000;          // characters per stored text field
const MAX_API_MESSAGES = 2_000_000;
const MAX_CALLS = 20;

async function connect(ctx: Ctx): Promise<sql.ConnectionPool> {
  if (SQL_SERVER.startsWith('<') || SQL_DATABASE.startsWith('<')) {
    throw new Error('The app database is not configured: set SQL_SERVER and SQL_DATABASE in rayfin/functions/src/config.ts.');
  }
  // serverFqdn from Fabric can carry the port as "host,1433".
  const [server, port] = SQL_SERVER.split(',');
  return sql.connect({
    server: server.trim(),
    port: port ? Number(port) : 1433,
    database: SQL_DATABASE,
    options: { encrypt: true, trustServerCertificate: false },
    authentication: { type: 'azure-active-directory-access-token', options: { token: ctx.Tokens.Sql } },
  });
}

async function withDb<T>(ctx: Ctx, fn: (pool: sql.ConnectionPool) => Promise<T>): Promise<T> {
  const pool = await connect(ctx);
  try { return await fn(pool); } finally { await pool.close(); }
}

const int = (v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const clip = (s: unknown, max: number) => String(s ?? '').slice(0, max);
const isGuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function checkCalls(calls: UsageCall[]): UsageCall[] {
  if (!Array.isArray(calls)) throw new Error('calls must be a list.');
  if (calls.length > MAX_CALLS) throw new Error(`At most ${MAX_CALLS} calls per request.`);
  return calls;
}

async function insertCalls(
  tx: sql.Transaction, userId: string, feature: string, calls: UsageCall[], threadId: string | null, messageId: number | null,
): Promise<void> {
  for (const c of calls) {
    await new sql.Request(tx)
      .input('user_id', sql.NVarChar(200), userId)
      .input('conversation_id', sql.NVarChar(100), threadId)
      .input('message_id', sql.BigInt, messageId)
      .input('feature', sql.NVarChar(50), feature)
      .input('model', sql.NVarChar(100), clip(c.model, 100))
      .input('input_tokens', sql.Int, int(c.inputTokens))
      .input('output_tokens', sql.Int, int(c.outputTokens))
      .input('cache_write_tokens', sql.Int, int(c.cacheWriteTokens))
      .input('cache_read_tokens', sql.Int, int(c.cacheReadTokens))
      .input('request_id', sql.NVarChar(100), c.requestId ? clip(c.requestId, 100) : null)
      .query(`INSERT INTO dbo.token_usage
        (user_id, conversation_id, message_id, feature, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, request_id)
        VALUES (@user_id, @conversation_id, @message_id, @feature, @model, @input_tokens, @output_tokens, @cache_write_tokens, @cache_read_tokens, @request_id)`);
  }
}

/** Usage counts every token Claude billed: input, output, cache writes and cache reads, for the current UTC month. */
async function readUsage(pool: sql.ConnectionPool, userId: string): Promise<UsageSummary> {
  const r = await pool.request()
    .input('user_id', sql.NVarChar(200), userId)
    .query(`DECLARE @start DATETIME2 = DATEFROMPARTS(YEAR(SYSUTCDATETIME()), MONTH(SYSUTCDATETIME()), 1);
      SELECT
        @start AS period_start,
        COALESCE(SUM(CAST(input_tokens AS BIGINT) + output_tokens + COALESCE(cache_write_tokens, 0) + COALESCE(cache_read_tokens, 0)), 0) AS used,
        COALESCE(SUM(CASE WHEN user_id = @user_id
          THEN CAST(input_tokens AS BIGINT) + output_tokens + COALESCE(cache_write_tokens, 0) + COALESCE(cache_read_tokens, 0) ELSE 0 END), 0) AS my_used,
        (SELECT monthly_limit FROM dbo.token_quota WHERE scope = 'global') AS monthly_limit
      FROM dbo.token_usage WHERE created_at >= @start`);
  const row = r.recordset[0];
  return {
    used: Number(row.used),
    myUsed: Number(row.my_used),
    limit: row.monthly_limit == null ? null : Number(row.monthly_limit),
    periodStart: new Date(row.period_start).toISOString(),
  };
}

/* ------------------------------------------------------------------ functions */

/** This month's token usage and quota, for the usage bar. */
udf.func('getUsage', async (ctx: RayfinContext<Record<string, any>, AudienceType.Sql>): Promise<UsageSummary> => {
  return withDb(ctx, (pool) => readUsage(pool, ctx.user.id));
}, []);

/** Records Claude calls that are not part of the C-01 chat history (C-03 Action chat and translation). */
udf.func('recordUsage', async (
  feature: string, calls: UsageCall[], ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<UsageSummary> => {
  if (!FEATURES.includes(feature)) throw new Error(`Unknown feature: ${feature}`);
  checkCalls(calls);
  return withDb(ctx, async (pool) => {
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await insertCalls(tx, ctx.user.id, feature, calls, null, null);
      await tx.commit();
    } catch (e) { await tx.rollback(); throw e; }
    return readUsage(pool, ctx.user.id);
  });
}, []);

/** Saves one C-01 question and answer (creating the thread on the first question) with the usage it caused. */
udf.func('saveChatTurn', async (
  turn: ChatTurnInput, ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<ChatTurnResult> => {
  const calls = checkCalls(turn.calls);
  const userId = ctx.user.id;
  if (turn.apiMessages && turn.apiMessages.length > MAX_API_MESSAGES) throw new Error('The conversation is too long to save.');
  return withDb(ctx, async (pool) => {
    const tx = new sql.Transaction(pool);
    await tx.begin();
    let saved: { threadId: string; messageId: number };
    try {
      let threadId = turn.threadId || '';
      if (threadId) {
        if (!isGuid(threadId)) throw new Error('Invalid thread id.');
        const own = await new sql.Request(tx)
          .input('thread_id', sql.UniqueIdentifier, threadId).input('user_id', sql.NVarChar(200), userId)
          .query('SELECT 1 AS ok FROM dbo.ai_chat_thread WHERE thread_id = @thread_id AND user_id = @user_id AND is_deleted = 0');
        if (!own.recordset.length) throw new Error('Chat not found.');
        await new sql.Request(tx).input('thread_id', sql.UniqueIdentifier, threadId)
          .query('UPDATE dbo.ai_chat_thread SET last_message_at = SYSUTCDATETIME() WHERE thread_id = @thread_id');
      } else {
        const created = await new sql.Request(tx)
          .input('user_id', sql.NVarChar(200), userId)
          .input('title', sql.NVarChar(200), clip(turn.question, 200))
          .query(`INSERT INTO dbo.ai_chat_thread (user_id, title, last_message_at)
            OUTPUT CONVERT(NVARCHAR(36), INSERTED.thread_id) AS thread_id
            VALUES (@user_id, @title, SYSUTCDATETIME())`);
        threadId = created.recordset[0].thread_id;
      }
      const insertMessage = async (role: string, content: string, extra: { sources?: string; apiMessages?: string; model?: string }) => {
        const r = await new sql.Request(tx)
          .input('thread_id', sql.UniqueIdentifier, threadId)
          .input('role', sql.NVarChar(20), role)
          .input('content', sql.NVarChar(sql.MAX), clip(content, MAX_TEXT))
          .input('context', sql.NVarChar(sql.MAX), clip(turn.context, MAX_TEXT))
          .input('sources', sql.NVarChar(sql.MAX), extra.sources ? clip(extra.sources, MAX_TEXT) : null)
          .input('api_messages', sql.NVarChar(sql.MAX), extra.apiMessages ?? null)
          .input('model', sql.NVarChar(100), extra.model ? clip(extra.model, 100) : null)
          .query(`INSERT INTO dbo.ai_chat_message (thread_id, role, content, context, sources, api_messages, model)
            OUTPUT INSERTED.message_id VALUES (@thread_id, @role, @content, @context, @sources, @api_messages, @model)`);
        return Number(r.recordset[0].message_id);
      };
      await insertMessage('user', turn.question, {});
      const messageId = await insertMessage('assistant', turn.answer, { sources: turn.sources, apiMessages: turn.apiMessages, model: turn.model });
      await insertCalls(tx, userId, 'ai_chat', calls, threadId, messageId);
      await tx.commit();
      saved = { threadId, messageId };
    } catch (e) { await tx.rollback(); throw e; }
    return { ...saved, usage: await readUsage(pool, userId) };
  });
}, []);

/** The caller's recent C-01 chats, newest first. */
udf.func('listChatThreads', async (ctx: RayfinContext<Record<string, any>, AudienceType.Sql>): Promise<ChatThreadItem[]> => {
  return withDb(ctx, async (pool) => {
    const r = await pool.request()
      .input('user_id', sql.NVarChar(200), ctx.user.id)
      .input('limit', sql.Int, THREAD_LIST_LIMIT)
      .query(`SELECT TOP (@limit) CONVERT(NVARCHAR(36), thread_id) AS thread_id, title, last_message_at
        FROM dbo.ai_chat_thread WHERE user_id = @user_id AND is_deleted = 0 ORDER BY last_message_at DESC`);
    return r.recordset.map((x) => ({ threadId: x.thread_id, title: x.title || '', lastMessageAt: new Date(x.last_message_at).toISOString() }));
  });
}, []);

/** All messages of one of the caller's chats, oldest first. */
udf.func('getChatThread', async (
  threadId: string, ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<ChatMessageItem[]> => {
  if (!isGuid(threadId)) throw new Error('Invalid thread id.');
  return withDb(ctx, async (pool) => {
    const r = await pool.request()
      .input('thread_id', sql.UniqueIdentifier, threadId)
      .input('user_id', sql.NVarChar(200), ctx.user.id)
      .query(`SELECT m.message_id, m.role, m.content, m.context, m.sources, m.api_messages, m.model, m.created_at
        FROM dbo.ai_chat_message m JOIN dbo.ai_chat_thread t ON t.thread_id = m.thread_id
        WHERE m.thread_id = @thread_id AND t.user_id = @user_id AND t.is_deleted = 0
        ORDER BY m.message_id`);
    return r.recordset.map((x) => ({
      messageId: Number(x.message_id), role: x.role, content: x.content || '', context: x.context || '',
      sources: x.sources || '', apiMessages: x.api_messages || '', model: x.model || '', createdAt: new Date(x.created_at).toISOString(),
    }));
  });
}, []);

/** Hides one of the caller's chats from the history (kept in the table; is_deleted = 1). */
udf.func('deleteChatThread', async (
  threadId: string, ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<boolean> => {
  if (!isGuid(threadId)) throw new Error('Invalid thread id.');
  return withDb(ctx, async (pool) => {
    const r = await pool.request()
      .input('thread_id', sql.UniqueIdentifier, threadId)
      .input('user_id', sql.NVarChar(200), ctx.user.id)
      .query('UPDATE dbo.ai_chat_thread SET is_deleted = 1 WHERE thread_id = @thread_id AND user_id = @user_id');
    return r.rowsAffected[0] > 0;
  });
}, []);
