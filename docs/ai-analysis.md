# AI monthly analysis (notebook 04)

*Round 1 (14 Dec 2026): Insights, causes, A-01 summaries. Round 2 (15 Dec 2026, prompt monthly-v3): the team's finance-analyst skill, run_sql, three-tier materiality, certainty levels, AI-proposed Actions. 24 Dec 2026 (prompt monthly-v4): several months in one run (`PERIODS`), fixed Insight numbers, Japanese and Thai translations. F-01 explanation and Action assessment come later.*

On the Fabric host the app asks at start-up (after sign-in) which data to use; the last choice is the default:
- **AI analysis**: financial tables and the AI output of notebook 04 (Insights and proposed Actions) from `sm_aims`. The
  simulated decisions, chats, Factors and forecast versions start empty. Decisions on Actions are kept in the page only
  (not saved yet). Months without a notebook 04 run show
  "No AI analysis for {month} yet". The badge (bottom left) lists the analysed months and the latest run.
- **Simulated**: the mock JSON files, exactly as on GitHub Pages. Token usage and chat history still work when signed in.

Locally and on GitHub Pages the app always uses the simulated data.

## How a run works

```text
fact_financial + dimensions ──┐
fact_sales / purchase / production / expense_journal (evidence vs prior year) ──┤
doc_content (company documents from SharePoint) ──┤
                                                  ▼
             notebook 04: variance tables (code) ──► Claude (submit_analysis tool)
                                                  │   picks Insights as filters, marks one-offs,
                                                  │   writes titles, causes, summaries
                                                  ▼
             checks (code) ── problems ──► back to Claude (up to MAX_ROUNDS)
                                                  │ ok
                                                  ▼
             figures calculated from the filters (code) ──► Delta tables in lh_aims
```

| Rule | Detail |
|---|---|
| Basis | YTD actual vs budget of the fiscal year, for each month in `PERIODS` |
| Figures | Calculated by code from each Insight's filter: `impact_ytd`, `impact_month` per Metric |
| Annual OP impact | YTD OP ÷ months elapsed × 12; one-off Insights (timing effects such as delayed orders, single events): YTD |
| Materiality | Three tiers. **Must show:** gaps ≥ `MUST_SHOW_PCT` (5%) of the department's annual budget (`MUST_SHOW_BASE` "OP": absolute OP budget, so cost centres work; "METRIC": REV/GP/SGA budget) must be covered by an Insight — the AI cannot hide them. **AI decides:** smaller gaps, with a `why_it_matters` sentence. **Not sent:** gaps below `FLOOR_YTD` (0.3M YTD). At most `MAX_INSIGHTS` (10); the rest is "Other". |
| Overlap | Two Insights may not cover the same fact rows |
| Departments | Each company Insight `IS-00n` is split into `IS-00n-<org>` per department with a non-zero share; departments add up to the company |
| Data access | Overview calculated by code + **run_sql**: the AI may run read-only Spark SQL on the Lakehouse (SELECT/WITH only, no app_*/ai_* tables, `SQL_MAX_ROWS` rows, `MAX_SQL_QUERIES` calls). Documents (`doc_content`) can be switched off with `USE_DOCUMENTS`. |
| Skill | `USE_SKILL`: the team's **finance-analyst** skill (`SKILL_ID`, `SKILL_VERSION`) with the code execution tool. The skill sets how to analyse; the notebook's prompt sets data, tools and output. |
| Figures in text | Every number in titles, reasons, causes, Actions and summaries must exist in the overview, a query result or the documents (years and integers ≤ 12 excepted) |
| Causes | Per department, with a sub-filter (impact calculated by code), a **certainty** (FACT, OBSERVATION, CONFIRMED_DRIVER, HYPOTHESIS) and optionally an evidence row |
| Actions | ISSUE: `ACTIONS_PER_ISSUE` (1–2) per department part; OPPORTUNITY: 0–`ACTIONS_PER_OPPORTUNITY` (1). The AI gives `effect_kind` (REV/COGS/SGA), `share_of_gap` and `start_period`; the code builds the monthly plan: share × the department's monthly gap, ramping 50% → 75% → 100% to the fiscal year end (one-off Insights: share × the YTD gap in total). Overlaps with another department are written in the description (one Action per department; see project notes). |
| Model | `MODEL` parameter, default Claude Opus 5.5; tokens (incl. prompt cache), queries and Actions stored in `ai_run` |
| Key | `get_claude_key()` reads the secret `KEY_SECRET_NAME` from Azure Key Vault `KEY_VAULT_URL` (`notebookutils.credentials.getSecret`) as the person running the notebook, or the schedule owner; that identity needs **Key Vault Secrets User** (or a Get-secrets policy). `DRY_RUN = True` checks the key can be read without calling Claude. `CLAUDE_API_KEY` is a test override only; keep it empty |
| Insight numbers | Never change. `ai_point_register` keeps every number with its type and filter; a gap reported before gets its old number in any month and any run (also when the AI writes the filter differently for the same rows), a new gap gets the next free number, whatever its size. Numbers are never reused. When the AI cuts a registered gap differently, it is asked once to use the registered filter; if it keeps its cut, that is a new Insight |
| Continuing gap | An Insight raised in an earlier month keeps its raised month, type and filter, so A-01's vs initial / vs last month compare the same slice; `continues_point_id` with another type or filter is sent back |
| Re-run | Running months again replaces their output (Insights raised in them, Actions, comments). Decisions made in the app belong to the old run and start again |

## One month or several
`PERIODS` lists the months, oldest first. Back-fill: `[202704, 202705, 202706]`; normal monthly run: only the new month.

- Each month is analysed as of its own month end. `run_sql` sees views that hide actuals of later months and forecasts made
  later; budgets stay complete. Documents have no month: the prompt tells the AI not to use what they report about later months.
- Actions are proposed in the last month only. An earlier month shows the current Actions of its Insights.
- Nothing is written until every month has passed the checks. If one fails, run section 3 again in the same session: only the
  missing months are asked again. `ai_run` logs the finished ones as `NOT_WRITTEN` until then.
- The months build on each other (raised month, vs initial / vs last month), so a month that already has later AI results
  cannot be run alone; the notebook says which `PERIODS` to use.
- A back-fill keeps the Insight numbers: the ones already in `app_point` are put in the register first.
- Teams messages and emails are left out (`USE_MESSAGES = False`): personal chats, and not limited to the month.
- To go back to the earlier results, restore the tables with Delta time travel
  (`DESCRIBE HISTORY app_point`, `RESTORE TABLE app_point TO VERSION AS OF n`; do it for every table listed below except `ai_run` and `ai_point_register`).

## Languages
The analysis is written in English. Section 6 of the notebook translates its texts into the languages in `TRANSLATE_TO`
(`["ja", "th"]`) and adds them to `ai_comment_text`; the app shows the row of the selected language, or English with a
"translation pending" note.

- **Only missing texts are translated**, so results of earlier runs can be translated without a new analysis: leave `PERIODS = []`
  (the default) and run all. A normal monthly run translates its new texts in the same run.
- **Checked by code, text by text:** every figure is there and none is added, years unchanged, amounts in 百万円 / ล้านเยน,
  names from the master data, ids and file names unchanged, written in the right script. A refused text is asked again (3 rounds);
  after that it stays in English and is listed. The meaning is not checked by code: let someone read it (the last table shows all
  languages side by side).
- **Correcting a translation:** change the row in `ai_comment_text` (and fill `reviewed_by`). Later runs do not touch it, unless the
  month itself is analysed again.
- **Words:** `TERMS` in `ai_analysis_core.py` follows the app's labels. A further language needs an entry in `LANGUAGES` and `TERMS`.
- **Texts written by code** (units, evidence, measurement method) are translated in the app: `App.codeText`, keys `cu_*` in `i18n.js`.
- Each language is logged in `ai_run` with `run_type` TRANSLATION and status TRANSLATED or TRANSLATED_PARTLY.

## Tables written (lh_aims)
Same names and columns as `docs/data-model.md`, plus a few run columns:

| Table | Notes |
|---|---|
| `ai_run` | + input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, api_calls, rounds, sql_queries, insights, actions, skill, problems |
| `ai_point_register` | one row per Insight number: type and filter; rows are only added (not in sm_aims) |
| `app_point` | + one_off, as_of_period_id, run_id; status `OPEN` for new Insights |
| `app_point_impact_snapshot` | one row per Insight × Metric for the period |
| `app_point_cause` | cause_id `CS-<period>-nn`; + certainty |
| `app_action` | `ACT-<n>-<org>-A<nn>`, origin AI, decision_state PROPOSED; + priority, share_of_gap, as_of_period_id, run_id |
| `app_action_target_metric`, `app_action_effect_monthly`, `app_action_measurement` | monthly plan per target Metric; DIRECT measurement on the Action's slice with a YTD baseline |
| `ai_comment`, `ai_comment_text` | `POINT_TITLE`, `POINT_REASON`, `POINT_CAUSE`, `ACTION_NAME`, `ACTION_DESCRIPTION`, `ACTION_EXPLANATION`, `A01_SUMMARY`; one row per language: English (`is_base`) plus `TRANSLATE_TO`. When you join these tables, filter `language_code` |

## Semantic model
Notebook 04's last step adds its tables to `sm_aims` the first time (only missing tables; Direct Lake then shows new
rows by itself). Notebook 02 also adds them when it rebuilds the model.

## Files
- `fabric/notebooks/ai_analysis_core.py`: the logic (pandas only, testable outside Fabric)
- `live-data/src/live-data.js`: start-up choice and AI-mode loading (`AI_TABLES`, `EMPTY_IN_AI_MODE`); build with `npm run build` in `live-data/`
- `fabric/tools/build-ai-analysis-notebook.py`: builds `fabric/notebooks/04_ai_monthly_analysis.ipynb` from it. Edit the core or the builder, then run `python3 fabric/tools/build-ai-analysis-notebook.py`.
