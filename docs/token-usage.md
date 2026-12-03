# Token usage and saved AI chats (Phase A)

The C-01 AI chat shows a **token usage bar** and keeps a **history of saved chats**. Every Claude call made by
C-01, C-03 (Action chat) and C-03 translation is recorded in a Fabric SQL database.

```
Browser (mockup)                          Rayfin functions (rayfin/functions)        Fabric SQL database
  C-01 / C-03 call Claude (user's key) ──►  saveChatTurn / recordUsage        ──►   token_usage, ai_chat_thread,
  usage bar, History list           ◄──   getUsage / listChatThreads / …     ◄──   ai_chat_message, token_quota
```

**Phase A limits.** The browser still calls Claude with the API key the user enters, and reports the usage
numbers afterwards. The quota is checked in the browser before asking, so it is advisory: someone who edits
the page can bypass it or send wrong numbers. Phase B moves the Claude call into a function that reads the key
from Azure Key Vault, so the numbers and the quota are enforced on the server.

The bar and the history appear only where the app functions are reachable: on the Fabric app host after sign-in
(live data). Locally or on simulated data the chat behaves as before.

## Setup

1. **Tables.** In the Fabric SQL database, run `fabric/sql/001_token_usage_and_ai_chat.sql`
   (New query → paste → Run). It is safe to run again: it creates only what is missing, adds
   `token_usage.message_id`, and sets a default monthly quota of 1,000,000 tokens.
2. **Connection.** Put the database's server and name in `rayfin/functions/src/config.ts`
   (`SQL_SERVER`, `SQL_DATABASE`). Find them in the SQL database: Settings → Connection strings
   (server like `xxxx.database.fabric.microsoft.com,1433`, database like `rayfin_app_db-xxxxxxxx`).
3. **Permission.** The functions connect as the **app identity: the owner of the Fabric app item**, not as
   the signed-in user. This repository deploys with a service principal (GitHub Action), so the owner is
   probably that service principal; check the owner of the app item in the Fabric workspace. Give it read and
   write access to the database, either as a workspace member with Contributor, or in the database:
   ```sql
   CREATE USER [<service principal or user name>] FROM EXTERNAL PROVIDER;
   ALTER ROLE db_datareader ADD MEMBER [<service principal or user name>];
   ALTER ROLE db_datawriter ADD MEMBER [<service principal or user name>];
   ```
4. **Deploy.** Merge to `main` (the GitHub Action runs `npm ci` for the functions, then `rayfin up`), or run
   `rayfin up` yourself. `rayfin up status` checks the endpoints afterwards.
5. **Check.** Open the app on the Fabric host, sign in, open AI chat: the bar shows *Tokens · <month>*.
   Ask a question with an API key set; the bar moves and **History** lists the chat. In the database:
   ```sql
   SELECT TOP 20 * FROM dbo.token_usage ORDER BY id DESC;
   SELECT TOP 20 * FROM dbo.ai_chat_message ORDER BY message_id DESC;
   ```

Change the quota with `UPDATE dbo.token_quota SET monthly_limit = 5000000 WHERE scope = 'global';`
(`NULL` = no limit).

## What is counted

One row in `token_usage` per Claude API call (a C-01 question can make several: one per tool round).
The bar counts input + output + cache-write + cache-read tokens for the current UTC month, for the whole app
("used") and for the signed-in user ("you"). `feature` is `ai_chat`, `action_chat` or `translate`.

## Functions

| Function | Input | Output |
|---|---|---|
| `getUsage` | — | `{ used, limit, myUsed, periodStart }` |
| `recordUsage` | `{ feature, calls[] }` | usage summary |
| `saveChatTurn` | `{ turn: { threadId?, question, answer, context, sources, apiMessages, model, calls[] } }` | `{ threadId, messageId, usage }` |
| `listChatThreads` | — | `[{ threadId, title, lastMessageAt }]` (30 newest) |
| `getChatThread` | `{ threadId }` | messages, oldest first |
| `deleteChatThread` | `{ threadId }` | `true` if hidden (`is_deleted = 1`, the rows stay) |

Every function filters by the caller (`ctx.user.id`): a user only sees and changes their own chats.
`user_id` is a pseudonymous identifier; apply your retention and deletion policy to these tables.

## Rebuilding the browser bundle

`mockup/js/live-data.js` is generated: after changing `live-data/src/live-data.js` run
`cd live-data && npm install && npm run build` (needs `rayfin/.deployments.json` for the fallback values).
