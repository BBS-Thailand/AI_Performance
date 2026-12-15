# AI monthly analysis (notebook 04)

*Decided 14 Dec 2026. Round 1: Insights, causes and A-01 summaries. Actions, F-01 explanation, Action assessment and translations come later.*

On the Fabric host the app asks at start-up (after sign-in) which data to use; the last choice is the default:
- **AI analysis**: financial tables and the AI output of notebook 04 from `sm_aims`. The simulated Actions, chats, Factors
  and forecast versions start empty (they belong to the simulated Insights). Months without a notebook 04 run show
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
| Basis | YTD actual vs budget of the fiscal year of `AS_OF_PERIOD` |
| Figures | Calculated by code from each Insight's filter: `impact_ytd`, `impact_month` per Metric |
| Annual OP impact | YTD OP ÷ months elapsed × 12; one-off Insights (timing effects such as delayed orders, single events): YTD |
| Threshold | annual OP impact ≥ `ANNUAL_OP_THRESHOLD` (5M); at most `MAX_INSIGHTS` (8); the rest is "Other" (calculated by the app) |
| Overlap | Two Insights may not cover the same fact rows |
| Departments | Each company Insight `IS-00n` is split into `IS-00n-<org>` per department with a non-zero share; departments add up to the company |
| Figures in text | Every number in titles, causes and summaries must exist in the data or documents sent to Claude (years and integers ≤ 12 excepted) |
| Causes | Per department, with a sub-filter (impact calculated by code) and optionally an evidence row (quantity / price / FX / yield change, calculated by code) |
| Model | `MODEL` parameter, default Claude Opus 5.5; tokens stored in `ai_run` |
| Key | `get_claude_key()` reads the secret `KEY_SECRET_NAME` from Azure Key Vault `KEY_VAULT_URL` (`notebookutils.credentials.getSecret`) as the person running the notebook, or the schedule owner; that identity needs **Key Vault Secrets User** (or a Get-secrets policy). `DRY_RUN = True` checks the key can be read without calling Claude. `CLAUDE_API_KEY` is a test override only; keep it empty |
| Re-run | Running a period again replaces that period's output |

## Tables written (lh_aims)
Same names and columns as `docs/data-model.md`, plus a few run columns:

| Table | Notes |
|---|---|
| `ai_run` | + input_tokens, output_tokens, api_calls, rounds, insights, problems |
| `app_point` | + one_off, as_of_period_id, run_id; status `OPEN` for new Insights |
| `app_point_impact_snapshot` | one row per Insight × Metric for the period |
| `app_point_cause` | cause_id `CS-<period>-nn` |
| `ai_comment`, `ai_comment_text` | `POINT_TITLE`, `POINT_CAUSE`, `A01_SUMMARY`; English only for now |

## Semantic model
Notebook 04's last step adds the six tables to `sm_aims` the first time (only missing tables; Direct Lake then shows new
rows by itself). Notebook 02 also adds them when it rebuilds the model.

## Files
- `fabric/notebooks/ai_analysis_core.py`: the logic (pandas only, testable outside Fabric)
- `live-data/src/live-data.js`: start-up choice and AI-mode loading (`AI_TABLES`, `EMPTY_IN_AI_MODE`); build with `npm run build` in `live-data/`
- `fabric/tools/build-ai-analysis-notebook.py`: builds `fabric/notebooks/04_ai_monthly_analysis.ipynb` from it. Edit the core or the builder, then run `python3 fabric/tools/build-ai-analysis-notebook.py`.
