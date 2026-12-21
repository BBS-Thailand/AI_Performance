/**
 * AIMS app functions: token usage, C-01 AI chat history and Action decisions, stored in the Fabric SQL database
 * (see config.ts).
 *
 * Phase B: askClaude makes each Claude call with the app's key (the Rayfin secret ANTHROPIC_API_KEY, never sent to the
 * browser), checks the monthly quota first and records the usage itself. The browser keeps the C-01 tool loop: it runs
 * the tools on data it read as the signed-in user (so row-level security applies) and sends the results back here.
 * Calls made in the browser with a user's own key (Phase A, the stand-alone mockup) are still reported by the browser.
 *
 * Every function connects as the app identity, so each one filters by the caller (ctx.user.id) itself:
 * a user only ever reads or changes their own chat threads.
 *
 * Action decisions (AI analysis mode) are shared, not per user: everyone sees the same Action Board, so
 * listActionDecisions returns every user's decisions for the given AI runs. Each row records the caller.
 */
import { UserDataFunctions, AudienceType, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import sql from 'mssql';
import Anthropic from '@anthropic-ai/sdk';
import {
  SQL_SERVER, SQL_DATABASE, THREAD_LIST_LIMIT, AI_MODELS, AI_MAX_TOKENS, AI_MAX_REQUEST_CHARS, AI_TIMEOUT_MS,
} from './config.js';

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
  recorded?: boolean;     // true: askClaude already stored this call (saveChatTurn only links it to the message)
};

/** One Claude call for askClaude. The JSON fields are passed through to the Messages API as they are. */
export type ClaudeRequest = {
  feature: string;        // ai_chat | action_chat | translate
  model: string;
  system: string;
  messages: string;       // JSON: the Messages API `messages` list
  tools?: string;         // JSON: the Messages API `tools` list (C-01 only)
  maxTokens: number;
};

/** Claude's reply (JSON: id, model, role, content, stop_reason, usage), the stored call and this month's usage. */
export type ClaudeResult = { message: string; call: UsageCall; usage: UsageSummary };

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

/** One Adopt / Reject / Hold / Cancel adoption made in the app on an Action that notebook 04 proposed. */
export type ActionDecisionInput = {
  runId: string;               // app_action.run_id: decisions belong to the AI run that proposed the Action
  actionId: string;
  decision: string;            // ADOPT | REJECT | HOLD | CANCEL_ADOPTION
  reason?: string;             // required for REJECT
  holdUntilPeriodId?: number;  // required for HOLD, e.g. 202709
  periodId: number;            // month selected in the app (adopted_period_id for ADOPT)
  decidedBy: string;           // app user id (the demo user in the POC)
  appDecidedAt?: string;       // time shown in the app (demo clock)
};

export type ActionDecisionItem = {
  decisionId: number;
  runId: string;
  actionId: string;
  decision: string;
  reason: string | null;
  holdUntilPeriodId: number | null;
  periodId: number;
  decidedBy: string;
  appDecidedAt: string | null;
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

const DECISIONS = ['ADOPT', 'REJECT', 'HOLD', 'CANCEL_ADOPTION'];
const MAX_RUNS = 50;               // run ids per listActionDecisions call
const MAX_DECISIONS = 5000;        // rows per listActionDecisions call
const isRunId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(s);
const isActionId = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,50}$/.test(s);
const isPeriodId = (n: unknown) => Number.isInteger(n) && (n as number) >= 190001 && (n as number) <= 299912 && (n as number) % 100 >= 1 && (n as number) % 100 <= 12;

function decisionItem(x: Record<string, any>): ActionDecisionItem {
  return {
    decisionId: Number(x.decision_id), runId: x.run_id, actionId: x.action_id, decision: x.decision,
    reason: x.reason ?? null, holdUntilPeriodId: x.hold_until_period_id == null ? null : Number(x.hold_until_period_id),
    periodId: Number(x.period_id), decidedBy: x.decided_by, appDecidedAt: x.app_decided_at ?? null,
    createdAt: new Date(x.created_at).toISOString(),
  };
}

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

/**
 * Stores the calls of a C-01 turn against its message. Calls askClaude already stored (same user and request id) are
 * only linked, so they are not counted twice; any other call is inserted.
 */
async function storeTurnCalls(tx: sql.Transaction, userId: string, calls: UsageCall[], threadId: string, messageId: number): Promise<void> {
  const fresh: UsageCall[] = [];
  for (const c of calls) {
    if (c.recorded && c.requestId) {
      const r = await new sql.Request(tx)
        .input('user_id', sql.NVarChar(200), userId)
        .input('request_id', sql.NVarChar(100), clip(c.requestId, 100))
        .input('conversation_id', sql.NVarChar(100), threadId)
        .input('message_id', sql.BigInt, messageId)
        .query(`UPDATE dbo.token_usage SET conversation_id = @conversation_id, message_id = @message_id
          WHERE user_id = @user_id AND request_id = @request_id`);
      if (r.rowsAffected[0] > 0) continue;
    }
    fresh.push(c);
  }
  await insertCalls(tx, userId, 'ai_chat', fresh, threadId, messageId);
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
  const fresh = checkCalls(calls).filter((c) => !c.recorded); // askClaude already stored the others
  return withDb(ctx, async (pool) => {
    if (fresh.length) {
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await insertCalls(tx, ctx.user.id, feature, fresh, null, null);
        await tx.commit();
      } catch (e) { await tx.rollback(); throw e; }
    }
    return readUsage(pool, ctx.user.id);
  });
}, []);

/**
 * One Claude call with the app's key. Errors start with a code the browser turns into a message in the user's
 * language: AI_NO_KEY, AI_KEY_REJECTED, AI_QUOTA, AI_RATE_LIMIT, AI_OVERLOADED, AI_TOO_LONG, AI_ERROR.
 * A call that fails is not billed by Anthropic, so only successful calls are recorded.
 */
udf.func('askClaude', async (
  request: ClaudeRequest, ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<ClaudeResult> => {
  const r = request || ({} as ClaudeRequest);
  if (!FEATURES.includes(r.feature)) throw new Error(`AI_ERROR: Unknown feature: ${r.feature}`);
  if (!AI_MODELS.includes(r.model)) throw new Error(`AI_ERROR: Model not allowed: ${r.model}`);
  const size = String(r.system ?? '').length + String(r.messages ?? '').length + String(r.tools ?? '').length;
  if (size > AI_MAX_REQUEST_CHARS) throw new Error('AI_TOO_LONG: The conversation is too long. Start a new chat.');
  const list = (json: string | undefined, name: string): unknown[] => {
    let v: unknown;
    try { v = JSON.parse(json || ''); } catch { throw new Error(`AI_ERROR: ${name} is not valid JSON.`); }
    if (!Array.isArray(v)) throw new Error(`AI_ERROR: ${name} must be a list.`);
    return v;
  };
  const messages = list(r.messages, 'messages');
  if (!messages.length) throw new Error('AI_ERROR: messages is empty.');
  const tools = r.tools ? list(r.tools, 'tools') : undefined;
  const maxTokens = Math.min(Math.max(int(r.maxTokens), 1), AI_MAX_TOKENS);

  let apiKey = '';
  try { apiKey = String(ctx.Secrets.ANTHROPIC_API_KEY || ''); } catch { apiKey = ''; }
  if (!apiKey) throw new Error('AI_NO_KEY: The secret ANTHROPIC_API_KEY is not set for this app (rayfin secret set ANTHROPIC_API_KEY).');

  const userId = ctx.user.id;
  // Quota first. The connection is closed while Claude answers, which can take a minute.
  const before = await withDb(ctx, (pool) => readUsage(pool, userId));
  if (before.limit != null && before.used >= before.limit) throw new Error('AI_QUOTA: The monthly token limit has been reached.');

  const body: Record<string, unknown> = { model: r.model, max_tokens: maxTokens, system: String(r.system ?? ''), messages };
  if (tools) body.tools = tools;
  if (r.model === 'claude-haiku-5-5') body.thinking = { type: 'disabled' }; // quick answers; other models keep their default

  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: AI_TIMEOUT_MS });
  let msg: Anthropic.Message;
  try {
    // Streamed on the server so long answers do not hit HTTP timeouts; the browser gets the whole reply at once.
    msg = await client.messages.stream(body as unknown as Anthropic.MessageStreamParams).finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.APIError) {
      const s = e.status;
      if (s === 401 || s === 403) throw new Error('AI_KEY_REJECTED: Anthropic rejected the app\'s API key.');
      if (s === 429) throw new Error('AI_RATE_LIMIT: Too many requests to Claude. Wait a moment and try again.');
      if (s === 529 || s === 503) throw new Error('AI_OVERLOADED: Claude is busy. Try again in a moment.');
      throw new Error(`AI_ERROR: Claude API error ${s ?? ''}: ${e.message}`);
    }
    throw new Error(`AI_ERROR: ${e instanceof Error ? e.message : String(e)}`);
  }

  const u = msg.usage;
  const call: UsageCall = {
    model: msg.model || r.model,
    requestId: msg.id,
    inputTokens: u.input_tokens || 0,
    outputTokens: u.output_tokens || 0,
    cacheWriteTokens: u.cache_creation_input_tokens || 0,
    cacheReadTokens: u.cache_read_input_tokens || 0,
    recorded: true,
  };
  const usage = await withDb(ctx, async (pool) => {
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await insertCalls(tx, userId, r.feature, [call], null, null);
      await tx.commit();
    } catch (e) { await tx.rollback(); throw e; }
    return readUsage(pool, userId);
  });
  const message = JSON.stringify({ id: msg.id, model: msg.model, role: msg.role, content: msg.content, stop_reason: msg.stop_reason, usage: msg.usage });
  return { message, call, usage };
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
      await storeTurnCalls(tx, userId, calls, threadId, messageId);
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

/**
 * Stores one Action decision. The rules the app checks before (who may decide, an Action with measured effect cannot
 * be un-adopted) are not repeated here: the POC's users are demo users that the server does not know. Fields are checked.
 */
udf.func('saveActionDecision', async (
  input: ActionDecisionInput, ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<ActionDecisionItem> => {
  const d = input || ({} as ActionDecisionInput);
  if (!isRunId(d.runId)) throw new Error('Invalid run id.');
  if (!isActionId(d.actionId)) throw new Error('Invalid action id.');
  if (!DECISIONS.includes(d.decision)) throw new Error(`Unknown decision: ${d.decision}`);
  if (!isPeriodId(d.periodId)) throw new Error('Invalid period id.');
  const reason = d.reason ? clip(d.reason, 2000) : null;
  if (d.decision === 'REJECT' && !reason) throw new Error('A rejection needs a reason.');
  const holdUntil = d.holdUntilPeriodId == null ? null : d.holdUntilPeriodId;
  if (d.decision === 'HOLD' && !isPeriodId(holdUntil)) throw new Error('A hold needs a valid month to re-propose.');
  if (holdUntil != null && !isPeriodId(holdUntil)) throw new Error('Invalid hold month.');
  if (!d.decidedBy || typeof d.decidedBy !== 'string') throw new Error('decidedBy is required.');
  return withDb(ctx, async (pool) => {
    const r = await pool.request()
      .input('run_id', sql.NVarChar(100), d.runId)
      .input('action_id', sql.NVarChar(50), d.actionId)
      .input('decision', sql.NVarChar(20), d.decision)
      .input('reason', sql.NVarChar(2000), reason)
      .input('hold_until_period_id', sql.Int, d.decision === 'HOLD' ? holdUntil : null)
      .input('period_id', sql.Int, d.periodId)
      .input('decided_by', sql.NVarChar(50), clip(d.decidedBy, 50))
      .input('app_decided_at', sql.NVarChar(40), d.appDecidedAt ? clip(d.appDecidedAt, 40) : null)
      .input('user_id', sql.NVarChar(200), ctx.user.id)
      .query(`INSERT INTO dbo.app_action_decision
        (run_id, action_id, decision, reason, hold_until_period_id, period_id, decided_by, app_decided_at, user_id)
        OUTPUT INSERTED.decision_id, INSERTED.run_id, INSERTED.action_id, INSERTED.decision, INSERTED.reason,
          INSERTED.hold_until_period_id, INSERTED.period_id, INSERTED.decided_by, INSERTED.app_decided_at, INSERTED.created_at
        VALUES (@run_id, @action_id, @decision, @reason, @hold_until_period_id, @period_id, @decided_by, @app_decided_at, @user_id)`);
    return decisionItem(r.recordset[0]);
  });
}, []);

/** Every decision on the Actions of the given AI runs, oldest first, for the app to replay on start. */
udf.func('listActionDecisions', async (
  runIds: string[], ctx: RayfinContext<Record<string, any>, AudienceType.Sql>,
): Promise<ActionDecisionItem[]> => {
  if (!Array.isArray(runIds)) throw new Error('runIds must be a list.');
  const ids = [...new Set(runIds)];
  if (ids.length > MAX_RUNS) throw new Error(`At most ${MAX_RUNS} run ids per call.`);
  if (!ids.every(isRunId)) throw new Error('Invalid run id.');
  if (!ids.length) return [];
  return withDb(ctx, async (pool) => {
    const r = await pool.request()
      .input('ids', sql.NVarChar(sql.MAX), ids.join('|'))
      .input('limit', sql.Int, MAX_DECISIONS)
      .query(`SELECT TOP (@limit) decision_id, run_id, action_id, decision, reason, hold_until_period_id, period_id,
          decided_by, app_decided_at, created_at
        FROM dbo.app_action_decision
        WHERE run_id IN (SELECT value FROM STRING_SPLIT(@ids, '|'))
        ORDER BY decision_id`);
    return r.recordset.map(decisionItem);
  });
}, []);
