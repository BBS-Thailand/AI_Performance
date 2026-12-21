/* AIMS app database (Fabric SQL database): Action decisions made in the app in the AI analysis mode
 * (Adopt / Reject / Hold / Cancel adoption on the Actions notebook 04 proposed).
 * One row per decision, never updated or deleted by the app: on start the app replays them in order, so the
 * Action Board survives a reload. Decisions belong to the AI run that proposed the Action (run_id); after a
 * new run of notebook 04 the new proposals start undecided and the old rows stay as history.
 * Safe to run more than once: it only creates what is missing.
 * Run it in the SQL database's query editor in Fabric (New query → paste → Run).
 */

IF OBJECT_ID('dbo.app_action_decision') IS NULL
CREATE TABLE dbo.app_action_decision (
    decision_id          BIGINT IDENTITY PRIMARY KEY,
    created_at           DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),   -- server time (UTC)
    customer_id          NVARCHAR(50)  NULL,      -- for later, when customers are separated
    run_id               NVARCHAR(100) NOT NULL,  -- ai_run.run_id of the run that proposed the Action
    action_id            NVARCHAR(50)  NOT NULL,  -- app_action.action_id
    decision             NVARCHAR(20)  NOT NULL
        CONSTRAINT ck_app_action_decision_decision CHECK (decision IN ('ADOPT', 'REJECT', 'HOLD', 'CANCEL_ADOPTION')),
    reason               NVARCHAR(2000) NULL,     -- required for REJECT
    hold_until_period_id INT NULL,                -- required for HOLD (e.g. 202709)
    period_id            INT NOT NULL,            -- month selected in the app when deciding; adopted_period_id for ADOPT
    decided_by           NVARCHAR(50)  NOT NULL,  -- app user who decided (app_user.user_id; the demo user in the POC)
    app_decided_at       NVARCHAR(40)  NULL,      -- time shown in the app (the mockup's demo clock)
    user_id              NVARCHAR(200) NOT NULL   -- signed-in caller (pseudonymous id from the function context)
);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'ix_app_action_decision_run' AND object_id = OBJECT_ID('dbo.app_action_decision'))
CREATE INDEX ix_app_action_decision_run ON dbo.app_action_decision (run_id, decision_id);
