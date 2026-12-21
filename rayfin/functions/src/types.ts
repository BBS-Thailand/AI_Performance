/**
 * Function schema types for RayfinClient.
 *
 * AUTO-GENERATED — do not edit manually.
 * Re-generated automatically when function source files change.
 *
 * If this file is not updating automatically, run:
 *   rayfin dev functions apply
 *
 * The schema is a closed object type: only the function names listed
 * below are accepted by RayfinClient.functions.<name>.invoke(...).
 * Adding, renaming, or changing the signature of a udf.func() call
 * regenerates this file and surfaces type errors at every consumer.
 *
 * IMPORTANT: This file must NOT import any Node.js packages — it is
 * resolved by the frontend app's TypeScript compiler.
 */

export type AppFunctionsSchema = {
  getUsage: {
    input: Record<string, never>;
    output: { used: number; limit: null | number; myUsed: number; periodStart: string };
  };
  recordUsage: {
    input: { feature: string; calls: { model: string; requestId?: undefined | string; inputTokens: number; outputTokens: number; cacheWriteTokens?: undefined | number; cacheReadTokens?: undefined | number; recorded?: undefined | false | true }[] };
    output: { used: number; limit: null | number; myUsed: number; periodStart: string };
  };
  askClaude: {
    input: { request: { feature: string; model: string; system: string; messages: string; tools?: undefined | string; maxTokens: number } };
    output: { message: string; call: { model: string; requestId?: undefined | string; inputTokens: number; outputTokens: number; cacheWriteTokens?: undefined | number; cacheReadTokens?: undefined | number; recorded?: undefined | false | true }; usage: { used: number; limit: null | number; myUsed: number; periodStart: string } };
  };
  saveChatTurn: {
    input: { turn: { threadId?: undefined | string; question: string; answer: string; context: string; sources: string; apiMessages: string; model: string; calls: { model: string; requestId?: undefined | string; inputTokens: number; outputTokens: number; cacheWriteTokens?: undefined | number; cacheReadTokens?: undefined | number; recorded?: undefined | false | true }[] } };
    output: { threadId: string; messageId: number; usage: { used: number; limit: null | number; myUsed: number; periodStart: string } };
  };
  listChatThreads: {
    input: Record<string, never>;
    output: { threadId: string; title: string; lastMessageAt: string }[];
  };
  getChatThread: {
    input: { threadId: string };
    output: { messageId: number; role: string; content: string; context: string; sources: string; apiMessages: string; model: string; createdAt: string }[];
  };
  deleteChatThread: {
    input: { threadId: string };
    output: boolean;
  };
  saveActionDecision: {
    input: { input: { runId: string; actionId: string; decision: string; reason?: undefined | string; holdUntilPeriodId?: undefined | number; periodId: number; decidedBy: string; appDecidedAt?: undefined | string } };
    output: { decisionId: number; runId: string; actionId: string; decision: string; reason: null | string; holdUntilPeriodId: null | number; periodId: number; decidedBy: string; appDecidedAt: null | string; createdAt: string };
  };
  listActionDecisions: {
    input: { runIds: string[] };
    output: { decisionId: number; runId: string; actionId: string; decision: string; reason: null | string; holdUntilPeriodId: null | number; periodId: number; decidedBy: string; appDecidedAt: null | string; createdAt: string }[];
  };
};
