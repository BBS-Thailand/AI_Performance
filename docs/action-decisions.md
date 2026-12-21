# Action decisions in the AI analysis mode

In the AI analysis mode notebook 04 writes the Actions it proposes to lh_aims (`app_action`, all `PROPOSED`), and the app
reads them through the sm_aims semantic model. The Action Board (A-03) shows only **adopted** Actions. Decisions
(Adopt, Reject, Hold, Cancel adoption) are made in the app, so they are stored in the **Fabric SQL app database** and
replayed every time the app starts, so a reload no longer clears the Action Board.

```
Browser (app)                                  Rayfin functions (rayfin/functions)       Fabric SQL app database
  A-02 / P-01: Adopt, Reject, Hold ───────────►  saveActionDecision          ──────────►  dbo.app_action_decision
  start (AI analysis): replay, then show A-03 ◄── listActionDecisions(runIds) ◄──────────   (one row per decision)
```

**Why the SQL database and not the Lakehouse.** The app reads lh_aims only through sm_aims (Direct Lake, DAX, read-only):
it cannot write there. Writing a Delta table needs Spark or a notebook, which does not fit one click at a time. The SQL
database takes single inserts from the functions in milliseconds, keeps every row (who decided what, when) and is already
where the app writes its own data (token usage, chat history; see `docs/token-usage.md`). Financial source data and the AI
output stay in the Lakehouse; data the app creates goes to the SQL database, which Fabric mirrors to OneLake.

## Setup

1. **Table.** In the same Fabric SQL database as `docs/token-usage.md`, run `fabric/sql/002_action_decisions.sql`
   (New query → paste → Run). It is safe to run again. The functions' identity already has write access if the token
   usage setup was done.
2. **Deploy.** Merge to `main` (the GitHub Action deploys the app and the functions), or run `rayfin up`.
3. **Check.** Open the app on Fabric and choose **AI analysis**. The data badge (top right) says *Saved decisions: 0 applied*.
   Adopt an Action in A-02, open A-03: it is on the board. Reload the page: it is still there, and the badge counts it.
   In the database:
   ```sql
   SELECT TOP 20 * FROM dbo.app_action_decision ORDER BY decision_id DESC;
   ```
   If the badge says *Saved decisions not loaded* or a red message says *The decision was not saved*, the table or the
   functions are missing; decisions then stay in the page only, as before.

## How it works

- `saveActionDecision` stores one row: run id, Action id, decision, reason (Reject), month to re-propose (Hold), the month
  selected in the app, the app user who decided (the demo user in the POC), the time shown in the app and the signed-in
  caller (`ctx.user.id`). Rows are never updated or deleted by the app.
- On start, `listActionDecisions` returns the rows for the AI runs of the loaded Actions, oldest first, and the app
  replays them with the same code a click uses (`applyDecision` in `mockup/js/app.js`): Action state, adopted month,
  outlook = plan, decision log, audit. Then the first screen opens.
- A decision belongs to the AI run that proposed the Action (`app_action.run_id`). After a new run of notebook 04 the new
  proposals start undecided, even when Action ids repeat; the old rows stay as history.
- Decisions are shared: everyone sees the same Action Board. Simulated data is never saved.

## Limits (POC)

- Who may decide is checked in the browser (`canDecide`, by demo user), not on the server: the server does not know the
  demo users. With real users, check the caller's organization scope in `saveActionDecision`.
- Actions added in the page (P-01 *+ Add action*) are not saved, so their decisions are not saved either.
- Action chats (C-03), Factors and forecast versions still start empty in the AI analysis mode.
- Actual effects stay 0 until a measurement run writes them; the plan comes from notebook 04.
