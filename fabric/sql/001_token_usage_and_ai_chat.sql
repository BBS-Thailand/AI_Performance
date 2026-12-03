/* AIMS app database (Fabric SQL database): token usage, monthly quota and C-01 AI chat history.
 * Safe to run more than once: it only creates what is missing.
 * Run it in the SQL database's query editor in Fabric (New query → paste → Run).
 */

IF OBJECT_ID('dbo.token_usage') IS NULL
CREATE TABLE dbo.token_usage (
    id                 BIGINT IDENTITY PRIMARY KEY,
    created_at         DATETIME2 DEFAULT SYSUTCDATETIME(),
    customer_id        NVARCHAR(50)  NULL,      -- for later, when customers are separated
    user_id            NVARCHAR(200),
    conversation_id    NVARCHAR(100),           -- ai_chat_thread.thread_id for C-01
    feature            NVARCHAR(50),            -- 'ai_chat' (C-01), 'action_chat' (C-03), 'translate' (C-03)
    model              NVARCHAR(100),
    input_tokens       INT,
    output_tokens      INT,
    cache_write_tokens INT DEFAULT 0,
    cache_read_tokens  INT DEFAULT 0,
    request_id         NVARCHAR(100)            -- Claude response id
);

IF OBJECT_ID('dbo.token_quota') IS NULL
CREATE TABLE dbo.token_quota (
    scope         NVARCHAR(50) PRIMARY KEY,     -- 'global' for now
    monthly_limit BIGINT
);

IF NOT EXISTS (SELECT 1 FROM dbo.token_quota WHERE scope = 'global')
INSERT INTO dbo.token_quota (scope, monthly_limit) VALUES ('global', 1000000);

IF OBJECT_ID('dbo.ai_chat_thread') IS NULL
CREATE TABLE dbo.ai_chat_thread (
    thread_id       UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
    user_id         NVARCHAR(200) NOT NULL,
    customer_id     NVARCHAR(50)  NULL,
    title           NVARCHAR(200),
    created_at      DATETIME2 DEFAULT SYSUTCDATETIME(),
    last_message_at DATETIME2,
    is_deleted      BIT DEFAULT 0
);

IF OBJECT_ID('dbo.ai_chat_message') IS NULL
CREATE TABLE dbo.ai_chat_message (
    message_id   BIGINT IDENTITY PRIMARY KEY,
    thread_id    UNIQUEIDENTIFIER REFERENCES dbo.ai_chat_thread(thread_id),
    role         NVARCHAR(20),                  -- 'user' or 'assistant'
    content      NVARCHAR(MAX),                 -- text shown on screen
    context      NVARCHAR(MAX),                 -- JSON: screen, period, organization, language
    sources      NVARCHAR(MAX),                 -- JSON: sources, charts, buttons shown with the answer
    api_messages NVARCHAR(MAX),                 -- JSON: Claude messages incl. tool calls, to continue the chat later
    model        NVARCHAR(100),
    created_at   DATETIME2 DEFAULT SYSUTCDATETIME()
);

IF COL_LENGTH('dbo.token_usage', 'message_id') IS NULL
ALTER TABLE dbo.token_usage ADD message_id BIGINT NULL;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'ix_token_usage_created')
CREATE INDEX ix_token_usage_created ON dbo.token_usage (created_at) INCLUDE (input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, user_id);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'ix_ai_chat_thread_user')
CREATE INDEX ix_ai_chat_thread_user ON dbo.ai_chat_thread (user_id, is_deleted, last_message_at);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'ix_ai_chat_message_thread')
CREATE INDEX ix_ai_chat_message_thread ON dbo.ai_chat_message (thread_id, message_id);
