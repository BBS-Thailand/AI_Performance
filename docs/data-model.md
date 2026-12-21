# AI Management System — Data Model (v0.1, draft)

> **Status:** Draft target design for the Microsoft Fabric implementation.
> The HTML mockup (`mockup/`) uses **mock data with exactly these tables and columns**, so the
> production Fabric app can replace the mock data source without redesigning screens.
> **Source mapping is TBD** — see §7.

## 1. Architecture overview

```text
 Glasiaous API (P&L)                                     Budget / master data (source TBD)
        │  Pipeline: Glasiaous_API_Pipeline (Copy data, replace)        │
        ▼                                                               ▼
 ┌──────────────────────── Lakehouse (Delta tables) ─────────────────────────┐
 │ Bronze  stg_glasiaous_pl (working table, replaced each run)               │
 │         raw_glasiaous_pl_archive (append, keeps load history)  [proposed] │
 │ Silver  slv_pl_line (typed, mapped, de-duplicated)                         │
 │ Gold    dim_* / fact_financial / fact_baseline_forecast                    │
 └───────────────────────────────────────────────────────────────────────────┘
        │                                         ▲ (OneLake mirroring)
        ▼                                         │
 ┌──────────── Semantic model (Direct Lake) ─────────────┐   ┌─── Fabric SQL database ───┐
 │ Measures: Actual, Budget, Variance, Landing, ...      │◄──│ app_* tables (Points,      │
 │ RLS: user_org_scope × dim_organization                │   │ Actions, Factors, Forecast │
 └───────────────────────────────────────────────────────┘   │ versions, AI comments,     │
        │ DAX (Rayfin connector)                              │ chat, audit)              │
        ▼                                                     └──────────▲────────────────┘
 ┌──────────────── Fabric App (web UI) ──────────────────┐               │ User Data Functions
 │ A-01 … B-02, C-01, FN-01/02                            │───────────────┘ (validated writes)
 └────────────────────────────────────────────────────────┘
```

| Layer | Storage | Written by | Read by |
|---|---|---|---|
| Financial (gold) | Lakehouse Delta | Pipeline + Notebook | Semantic model |
| Application | Fabric SQL database | User Data Functions, AI jobs | Semantic model (via OneLake mirror), App |
| AI output | Fabric SQL database | Monthly AI job | Semantic model, App |

## 2. Conventions

| Topic | Rule |
|---|---|
| Unit | Amounts in **JPY millions**, `DECIMAL(18,2)`. Never float. |
| Fiscal year | April–March. `FY2027` = Apr 2027 – Mar 2028. |
| Period key | `period_id` = `YYYYMM` integer of the **calendar** month (e.g. `202706`). |
| Fact sign | `fact_financial.amount` is stored as a **natural positive balance** (revenue positive, costs positive). Metrics apply signs through `account_metric_map`. |
| Metric-level values | Every metric-level number (variance, Point impact, Action effect, Factor amount) is a **signed change in the metric's own value**. SG&A `+3` = SG&A increased by 3. |
| Favorable | `value × dim_metric.favorable_direction > 0` is favorable. SG&A has direction `-1`. |
| Variance | `actual − budget`. |
| Header period (mockup) | Interpreted as **YTD as of the selected closed month** (open question README §12-6). |
| IDs | Business IDs per README §3.4 (`IS-001`, `IS-001-SL`, `ACT-001-SL-A01`, `EV-001`). |
| Audit columns | All `app_*` tables: `created_at`, `created_by`, `modified_at`, `modified_by` (UTC). Omitted below for brevity. |
| Languages | `en`, `ja`, `th`, `zh-Hans`, `zh-Hant`, `id`, `vi`. |

## 3. Gold layer — Lakehouse (financial, read-only for the app)

### 3.1 Dimensions

**`dim_organization`** — company → division → department
| Column | Type | Notes |
|---|---|---|
| org_id | STRING (PK) | Stable code, e.g. `CO`, `DSL`, `SL` |
| org_code | STRING | Short code used in IDs (`SL`, `OS`, `MF`, `AD`) |
| org_name | STRING | Display name (localized names: `dim_organization_text`) |
| parent_org_id | STRING | NULL for company |
| org_level | INT | 1 company, 2 division, 3 department |
| org_path | STRING | `CO|DSL|SL` — used by RLS and roll-ups |
| is_leaf | BOOLEAN | Facts are loaded at leaf level only (prevents double counting) |
| sort_order | INT | |

**`dim_fiscal_period`**
| Column | Type | Notes |
|---|---|---|
| period_id | INT (PK) | `YYYYMM` |
| fiscal_year | INT | 2027 for Apr 2027 – Mar 2028 |
| fiscal_month_no | INT | 1 = April … 12 = March |
| fiscal_quarter | INT | 1–4 |
| calendar_year, calendar_month | INT | |
| start_date, end_date | DATE | |
| is_closed | BOOLEAN | Set by corporate planning close process |

**`dim_metric`** — the four fixed company Metrics
| Column | Type | Notes |
|---|---|---|
| metric_id | STRING (PK) | `REV`, `GP`, `SGA`, `OP` |
| metric_name | STRING | |
| favorable_direction | INT | `+1` (REV, GP, OP), `-1` (SGA) |
| sort_order | INT | |

**`dim_account`**
| Column | Type | Notes |
|---|---|---|
| account_id | STRING (PK) | e.g. `4010` |
| account_name | STRING | |
| account_class | STRING | `REVENUE`, `COGS`, `SGA` |
| sort_order | INT | |

**`account_metric_map`** — how accounts build Metrics
| Column | Type | Notes |
|---|---|---|
| account_id | STRING | |
| metric_id | STRING | |
| sign | INT | REVENUE → REV `+1`, GP `+1`, OP `+1`; COGS → GP `-1`, OP `-1`; SGA → SGA `+1`, OP `-1` |

**`dim_organization_text`**: `org_id`, `language_code`, `org_name` (localized names)
**`dim_customer`**: `customer_id`, `customer_name`, `region`, `country`, `owner_org_id`
**`dim_product`**: `product_id`, `product_name`, `product_category`
**`dim_scenario`**: `scenario_id` (`ACT`, `BUD`), `scenario_name`

**`org_metric_applicability`** — drives N/A rendering
| Column | Type | Notes |
|---|---|---|
| org_id, metric_id | STRING | |
| is_applicable | BOOLEAN | e.g. Administration: REV/GP = false |

### 3.2 Facts

**`fact_financial`** — actuals and original budget (leaf organizations only)
| Column | Type | Notes |
|---|---|---|
| period_id | INT | |
| org_id | STRING | Leaf org |
| account_id | STRING | |
| customer_id | STRING | `NA` when not applicable (e.g. SG&A) |
| product_id | STRING | `NA` when not applicable |
| scenario_id | STRING | `ACT`, `BUD` |
| amount | DECIMAL(18,2) | Natural positive balance |
| load_id | STRING | Pipeline run that produced the row (traceability) |

**`fact_baseline_forecast`** — forecast **without Actions** = option ① (written by the forecast notebook, see §3.1)
| Column | Type | Notes |
|---|---|---|
| forecast_run_id | STRING | |
| as_of_period_id | INT | Closed month the forecast was made from |
| period_id | INT | Forecasted month (whole fiscal year) |
| org_id, account_id | STRING | |
| amount | DECIMAL(18,2) | Closed months: actual **minus measured Action effect**; open months: no-Action forecast |

> **Why closed months exclude Action effects:** `Landing = Baseline + Action contribution + Factors`
> counts realized Action effect once, in the Action contribution. Otherwise it would be counted
> twice (already inside actuals).

### 3.3 Accounting source detail (draft, 2026-12-01)
The accounting system API has five tables. Profit/Loss lands as `src_pl_report` and feeds `fact_financial` (scenario `ACT`); the other four keep the
quantities the P&L lacks. Detail tables are in **whole JPY** (`DECIMAL(18,0)`) and must add up to `fact_financial`
actuals; the load checks this (`fabric/notebooks/01_load_mock_data.ipynb`). Columns are a draft until the real API
field lists arrive. Mock data and load steps: `fabric/README.md`.

| Table | Grain | Key columns | Reconciles to |
|---|---|---|---|
| `fact_sales` | sales voucher line (API: VoucherNo, RowNo) | voucher_no, row_no, slip_date, acct_year, acct_term, period_id, org_id, trade_pattern_code, trade_pattern_name, approve_status, customer_id, goods_code, product_id, goods_type_name, revenue_account_id (API Goods_ac_Code), warehouse_code, unit, quantity, unit_price_jpy, sales_amount_jpy (TaxableAmount_Sc), tax_rate, tax_amount_jpy, total_amount_jpy, cost_price_jpy, cost_amount_jpy (OutGoing_Amount), currency_code, exchange_rate, due_date, load_id | 4010/4020 (sales_amount) and 5010 (cost_amount) per org × customer × product × month |
| `fact_purchase` | purchase voucher line (API: VoucherNo, RowNo) | voucher_no, row_no, slip_date, acct_year, acct_term, period_id, org_id, trade_pattern_code, trade_pattern_name, approve_status, po_voucher_no (BasisVoucherNo), supplier_id (CorrespCode), goods_code, material_id, goods_type_name, purchase_account_code (Goods_ac_Code), inventory_account_code (Inv_ac_Code), warehouse_code, unit, quantity, unit_price_fc, currency_code, exchange_rate, amount_fc (InpAmount_Fc), purchase_amount_jpy (TaxableAmount_Sc), tax_rate, tax_amount_jpy, total_amount_jpy, due_date, load_id. No standard price (the API has none). | 5030 = purchase_amount_jpy − quantity × dim_material.std_unit_price_jpy, per month |
| `fact_production` | production voucher line (API: VoucherNo, RowNo) | voucher_no, row_no, slip_date, acct_year, acct_term, period_id, org_id, plan_type, trade_pattern_code (`prd01` RM to WIP / `prd02` WIP to FG), trade_pattern_name, goods_code, product_id, material_id, warehouse_code, inventory_account_code, unit, qty_in, qty_out, unit_price_jpy, in_amount_jpy, out_amount_jpy, currency_code, load_id | No P&L account (inventory movements at standard cost); products received cover sold quantity |
| `fact_expense_journal` | journal line | journal_no, line_no, posting_date, period_id, org_id, account_id, expense_category, vendor_name, description, amount_jpy, load_id | 6010–6050 per org × account × month |
| `src_pl_report` | P&L report row per month × department (API returns no period or department: the pipeline adds them from the request) | acct_year, acct_term, period_id, org_id, row_seq, indent (0 = heading, no account), dc_type, account_code (AcCode), sub_code, account_name (AcName, indented), balance_before (TotalBL = YTD before the month), amount (the month), total (= balance_before + amount), load_id. Sales positive, costs negative. Not in the semantic model. | amount × (REVENUE +1, else −1) = fact_financial ACT per org × account × month |
| `dim_supplier` | supplier | supplier_id, supplier_name, country, is_import, supplier_type (`CONTRACT`/`SPOT`) | |
| `dim_material` | material | material_id, material_name, material_group, unit, std_unit_price_jpy | |

Open: budget quantities (price/volume variance vs budget needs them) and the source of budget and master data.

### 3.1 Forecast model output (ML notebook)
The numbers come from a **regression model in a Fabric notebook**; the AI only explains them. The notebook
trains on monthly history (**actuals minus realized Action effects and flagged Factor events**, so the
baseline never double counts), backtests it, and writes:

| Table | Columns |
|---|---|
| `ml_model_run` | forecast_run_id, as_of_period_id, notebook, model_name, model_version, grain, training_from, training_to, training_months, features, target_adjustment, backtest_method, backtest_mape_rev / _gp / _sga / _op, interval_level, status, run_at |
| `ml_driver_sensitivity` | forecast_run_id, org_id (leaf), driver_id, metric_id, impact_per_unit_month (JPY M per +1 unit per month), importance_rank, significance (`HIGH`/`MEDIUM`/`LOW`), typical_fy_op_impact |
| `ml_forecast_range` | forecast_run_id, org_id, metric_id, baseline_fy, low, high (80% range of option ①) |
| `dim_forecast_driver` | driver_id (`FX_JPY_THB`, `VOLUME_PCT`, `PRICE_PCT`, `MATERIAL_PCT`), unit, value_type (`LEVEL`/`PCT`), budget_value, typical_change, decimals |

The pipeline order is: P&L load → notebook (`fact_baseline_forecast`, `ml_*`) → semantic model refresh →
AI explanation (`ai_comment` `F01_EXPLANATION`). Users toggling Factors in F-01 recalculate in the
browser from these tables — no notebook or AI call.

## 4. Application layer — Fabric SQL database

### 4.1 Security and user context
| Table | Columns |
|---|---|
| `app_user` | user_id (= Microsoft Entra **object ID**, permanent), entra_object_id, upn, display_name, email, role (`CORP_PLANNING`, `ORG_HEAD`, `ACTION_OWNER`; null until Corporate Planning sets it), home_org_id, is_active. Never deleted: a leaver is disabled in Entra and set `is_active = false`, so decisions, chats and audit history stay linked. |
| `app_user_org_scope` | user_id, org_id, can_edit (Individual Factors, new Actions), can_decide_action, can_confirm_forecast, source (`ADMIN` = set by Corporate Planning, `DEFAULT` = first sign-in), granted_by, granted_at. Scope includes descendants via org_path. |
| `app_user_preference` | user_id, language_code, last_period_id, last_org_id |

**Who is a user (Fabric migration, decided 2026-11-18).** Three layers, one tenant per app:

| Layer | Managed by | Decides |
|---|---|---|
| 1. Microsoft Entra ID sign-in | IT | Who can sign in. The app stores no passwords; the signed-in account is the user (the mockup's "Demo user" switch is removed). |
| 2. Fabric access through Entra security groups | IT | Who can open the app: an app-users group gets **Viewer-level** access to the app and semantic model; only the build/admin group holds workspace roles. Workspace Admin / Member / Contributor bypass semantic-model RLS, so business users must never be workspace members. |
| 3. `app_user` + `app_user_org_scope` | Corporate Planning (admin screen in the app) | Which organizations a person sees and what they may do. |

| Role | Sees | Edit (`can_edit`) | Decide Actions | Confirm Forecast | C-01 AI chat / C-03 Action chat |
|---|---|---|---|---|---|
| `CORP_PLANNING` | scope (normally the company) | yes | yes | per scope row | yes |
| `ORG_HEAD` | own organization and below | yes | yes | yes | yes |
| `ACTION_OWNER` | own organization and below | yes | no | no | yes |

- **First sign-in:** an app-group member with no `app_user` row is created with no role and one `DEFAULT` scope row on the home organization with every right off (**view-only**) (source of the home organization TBD, e.g. the Entra department attribute). Corporate Planning then sets the real scope.
- **Open question:** is a separate read-only role needed (e.g. staff who only read and chat)? It is not in the requirements or concept slides; decide it with the role-to-organization matrix (README §12, item 2).
- **Enforcement:** reads are filtered by semantic-model RLS for the signed-in user (screens and the C-01 tools alike); every write function re-checks `app_user_org_scope` server-side and never trusts the screen.
- **To verify in Fabric:** that User Data Functions receive the caller's identity (needed for the server-side check); capacity size vs. licensing (below F64, every report reader needs Power BI Pro); RLS on object ID (`USEROBJECTID()`) vs. UPN (`USERPRINCIPALNAME()`).

### 4.2 Points (AI-detected Issues / Opportunities)
| Table | Columns |
|---|---|
| `app_point` | point_id (`IS-001` / `IS-001-SL`), parent_point_id, point_no, org_id, point_type (`ISSUE`/`OPPORTUNITY`), status (`OPEN`, `IN_ACTION`, `RESOLVED`, `CLOSED`), raised_period_id, title_comment_id, gap_dimension (`CUSTOMER`/`PRODUCT`/`ACCOUNT` — A-02 decomposition chart), indicator_metric_id + indicator_filter (JSON — A-02 related-indicator chart) |
| `app_point_impact_snapshot` | point_id, as_of_period_id, metric_id, impact_ytd, impact_month (single-month impact), overall_impact_annual_op — one row per month the Point exists. A-01 second row (concept slide 38): **vs initial / vs last month** compare `impact_month` per Metric and `overall_impact_annual_op` for Overall impact (YTD only accumulates, so it can't show improvement). A Point raised in the selected month shows "Raised in {month} (new)" with no comparison. The A-01 main row Metric columns show `impact_month` (selected month only, concept slide 38 "Unit: JPY M (June)"); A-02 and the KPI cards stay YTD. |
| `app_point_cause` | cause_id, point_id, as_of_period_id, sort_order, quantity_value, quantity_unit, impact_op, evidence_ref (table/filter used), comment_id |

> Parent Point impact = Σ child Point impacts (enforced by AI job + reconciliation test).
> An **Other / unidentified** row is derived (`Metric variance − Σ Point impacts`), not stored. On A-01 it uses the selected month (`monthly variance − Σ impact_month`), so the table total equals that month's budget variance, not the YTD KPI cards.

### 4.3 Actions
| Table | Columns |
|---|---|
| `app_action` | action_id, point_id (child Point), owner_org_id, origin (`AI`/`USER`), seq_no, action_name + description (user-entered, original language), action_name_comment_id + description_comment_id (AI-generated, multilingual via `ai_comment_text`), effect_kind (`REV`/`COGS`/`SGA`), start_period_id, end_period_id, decision_state (`PROPOSED`, `ADOPTED`, `REJECTED`, `ON_HOLD`), execution_state (`NOT_STARTED`, `IN_PROGRESS`, `PAUSED`, `STOPPED`, `COMPLETED`), hold_until_period_id, adopted_period_id, latest_decider, latest_decided_at |
| `app_action_decision` | decision_id, action_id, decision (`ADOPT`, `REJECT`, `HOLD`, `CANCEL_ADOPTION`), reason, hold_until_period_id, decided_by, decided_at, overrides_decision_id — **append-only**. In the AI analysis mode stored in the Fabric SQL app database as `dbo.app_action_decision` (with run_id, period_id and the signed-in caller) and replayed on start; see `docs/action-decisions.md` |
| `app_action_measurement` | action_id, measurement_mode (`DIRECT`/`PROXY`), is_measurable, source_tables, source_filter, baseline_method, baseline_value (monthly level of the measured figure; A-05 draws plan / actual / outlook as this level ± effect), formula, proxy_indicator, proxy_reliability, ai_comment_id |
| `app_action_target_metric` | action_id, metric_id |
| `app_action_effect_monthly` | action_id, metric_id, period_id, planned_effect (frozen at adoption), actual_effect (measured, after Factor exclusion; NULL for open months), outlook_effect (current reforecast; open months), excluded_factor_amount |
| `app_action_progress` | action_id, period_id, progress_pct (calculated, see below), ai_status (calculated from the pace, see below) (`ON_TRACK`, `DELAYED`, `AT_RISK`, `EFFECTIVE`, `COMPLETED`), outlook_total_op (snapshot for "outlook vs initial plan"), comment_id, assessment_stale (progress changed after the AI assessment), updated_by, updated_at |

> **No manual effect entry.** `actual_effect` is written only by the measurement job.
> `planned_effect` is written once by P-01 AI analysis and never overwritten after adoption.
>
> **Progress is calculated (A-03).** Nobody enters progress. After each month close the measurement job writes
> `progress_pct` = Σ measured `actual_effect` (OP) up to that month ÷ Σ `planned_effect` (OP) over the whole Action term,
> rounded, never below 0 (may exceed 100). The mockup calculates the same value on the fly (`M.progressCalc`), and A-03
> shows the inputs: formula, monthly plan and actual, measurement source (`app_action_measurement`), excluded Factors,
> share of the term elapsed and actual vs plan to date. Progress does **not** change `outlook_effect`, so F-01 is
> unaffected. `ai_status` is calculated too: Σ actual ÷ Σ planned effect **up to that month** (≥100% `EFFECTIVE`, ≥90%
> `ON_TRACK`, ≥70% `DELAYED`, else `AT_RISK`; `COMPLETED` when the Action is completed; the app shows `NOT_STARTED` before the
> first month). `comment_id` is the AI's explanation for the month, shown with its source; it may quote only Action
> figures and the Action chat. Monthly plans may ramp up (P-01 weights), so early months are not judged against a flat
> share. How the outlook is reforecast in production (AI/ML) is open.

### 4.4 Individual Factors
| Table | Columns |
|---|---|
| `dim_factor_type` | category (fixed list: `FX`, `VOLUME`, `PRICE`, `MATERIAL`, `ORDER_DELAY`, `LAUNCH`, `EVENT`), input_mode (`DRIVER` / `AMOUNT`), driver_id, sort_order |
| `app_factor` | factor_id (`EV-001`), category (→ `dim_factor_type`), title (user text) or title_comment_id (AI text), start_period_id, end_period_id, input_mode, driver_id, driver_from, driver_to, sensitivity_run_id, evidence_memo, registered_period_id, default_included (default checkbox in F-01), is_deleted, created_by, created_at |
| `app_factor_org` | factor_id, org_id |
| `app_factor_amount` | factor_id, org_id, metric_id, period_id, amount (signed metric change). `DRIVER` factors: amount = (driver_to − driver_from) × `ml_driver_sensitivity` of `sensitivity_run_id`, calculated by P-02 on save (OP = GP − SG&A); `AMOUNT` factors: typed by the user |
| `app_action_factor_exclusion` | action_id, factor_id, metric_id, period_from, period_to, excluded_amount, method_comment_id |

### 4.5 Forecast versions
| Table | Columns |
|---|---|
| `app_forecast_version` | forecast_version_id, org_id, fiscal_year, as_of_period_id, version_no, confirmed_at, confirmed_by, baseline_run_id, note |
| `app_forecast_version_line` | forecast_version_id, metric_id, budget_annual, baseline_no_action, action_contribution, factor_contribution, landing — **frozen snapshot** |
| `app_forecast_version_monthly` | forecast_version_id, metric_id, period_id, actual, baseline (option ①), with_actions (option ②), forecast (option ③ = landing), budget |
| `app_forecast_factor_selection` | forecast_version_id, factor_id, is_included, applied_amount_op |
| `app_forecast_version_action` | forecast_version_id, action_id, metric_id, outlook_effect |

> Company Forecast is **not stored** — it is Σ of each organization's latest confirmed version.

### 4.6 AI output (monthly, multilingual)
| Table | Columns |
|---|---|
| `ai_run` | run_id, run_type (`MONTHLY_ANALYSIS`, `ACTION_ASSESSMENT`, `FORECAST_EXPLANATION`), as_of_period_id, model_name, prompt_version, source_load_id, status, started_at, finished_at |
| `ai_comment` | comment_id, run_id, as_of_period_id, org_id, comment_type (`A01_SUMMARY`, `POINT_TITLE`, `POINT_CAUSE`, `ACTION_EXPLANATION`, `ACTION_ASSESSMENT`, `F01_EXPLANATION`, `A04_INSIGHT`), entity_type, entity_id, metric_id (A04_INSIGHT: one comment per org × Metric), base_language, version, is_current, basis_landing_op / basis_outlook (figure the text was written from; the screen flags the text as outdated when the live figure differs) |
| `ai_comment_text` | comment_id, language_code, text, is_base, translated_at, reviewed_by |

Rules: numbers live in structured tables, not only in text; analysis is generated once in the base
language and **translated** to the other six; re-runs create a new `version` (never overwrite).

### 4.7 Collaboration and audit
| Table | Columns |
|---|---|
| `app_chat_thread` | thread_id, action_id (1:1), created_by, created_at — one chat per adopted Action, started by a user (never created automatically) |
| `app_chat_participant` | thread_id, user_id, added_by (the starter invites people; the starter and authorized users invite / remove later; every invitee always gets an email + an `INVITE` notification) |
| `app_chat_message` | message_id, thread_id, author_id, message_type (`MESSAGE`, `PROGRESS_REQUEST`, `SYSTEM`, `AI` = an AI answer visible to every participant; author_id = the requester), body, mentions, email_notified, due_date, sent_at, language_code, ai_question (the @AI question, or `SUMMARY`), ai_model, ai_unverified (numbers in the answer not found in the Action data). Append-only: no edit or delete |
| `app_chat_message_text` | message_id, language_code, body, translated_by (`AI` / `MOCK`), translated_at — translations shown by the C-03 Translate button |
| `app_notification` | notification_id, user_id, thread_id, message_id, kind (`MENTION`, `MESSAGE`, `AI`, `INVITE`, `SYSTEM`), from_id, email_sent, created_at, read_at — in-app bell; the same record drives the email (Power Automate / Graph) |
| `app_chat_read` | thread_id, user_id, last_read_message_id (unread counts; own messages never count) |

> **Company documents:** `doc_content` and `doc_file` in lh_aims, loaded from SharePoint by notebook 03 (see `docs/company-docs.md`); `doc_content` is added to sm_aims for the C-01 chat.
>
> **Teams messages:** `teams_message`, `teams_conversation` and `teams_sync_state` in lh_aims, loaded from Microsoft Teams through Microsoft Graph by notebook 05 (see `docs/teams-chats.md`); `teams_message` and `teams_conversation` are added to sm_aims for the C-01 chat tool `get_teams_messages`.
>
> **C-01 AI chat:** saved in the Fabric SQL app database (`ai_chat_thread`, `ai_chat_message`; token usage in `token_usage`, monthly quota in `token_quota`; see `docs/token-usage.md`). Without the app functions (simulated data, local files) the conversation is per browser session. The AI reads data only through read-only tools — screen context, KPIs, Metric definition (account mapping and formula), BI query (`M.biQuery`, the B-01 cube), Points, Actions, Forecast, company documents, Teams messages and a “stop this Action” what-if that uses the F-01 rule — all limited to the selected organization (within the user’s scope) and fiscal year. In production the same tools run DAX on the semantic model as the signed-in user (RLS). Every figure comes from a tool; the app draws charts and lists the sources.

> **C-03 AI:** an `@AI` question is posted as a normal message and the answer follows as an `AI` message that every participant sees; **Summarize** posts an `AI` message too. Only **Draft reply** stays private (it is written in the user’s name). Override notices and progress notes go to the chat only when one exists. The AI receives only the Action’s own figures, assessment, history and thread, quotes those figures and never estimates new numbers. The mockup calls Claude from the browser with the presenter’s own API key (session storage only, default model Claude Haiku 5.5); without a key it shows pre-written replies built from the same data.
| `app_audit_event` | event_id, resource_type, resource_id, actor_type (`USER`/`AI`/`SYSTEM`), actor_id, event_type, old_value, new_value, occurred_at |
| `app_saved_bi_view` | view_id, owner_id, name, definition_json (`rows`, `cols`, `measures` [list; `measure` = first, kept for older views], `scenario` — `ALL` when scenario is on an axis, `range` `MONTH`/`YTD`/`FY`, `filters` [{dim, value}]), shared |
| `app_report_favorite` | user_id, report_id (B-02 favorites; the mockup keeps it in memory only) |

## 5. Semantic model (Direct Lake) — key measures

```DAX
Metric Value  := SUMX ( fact_financial, fact_financial[amount] * RELATED ( account_metric_map[sign] ) )
-- (implemented via the account_metric_map bridge filtered by selected dim_metric)
Actual        := CALCULATE ( [Metric Value], dim_scenario[scenario_id] = "ACT" )
Budget        := CALCULATE ( [Metric Value], dim_scenario[scenario_id] = "BUD" )
Actual YTD    := CALCULATE ( [Actual], DATESYTD-equivalent on dim_fiscal_period (fiscal_year, fiscal_month_no <= selected) )
Variance YTD  := [Actual YTD] - [Budget YTD]
Is Favorable  := [Variance YTD] * SELECTEDVALUE ( dim_metric[favorable_direction] ) > 0
Budget Annual := CALCULATE ( [Budget], ALLEXCEPT on fiscal_year )
Baseline No Action  := SUM ( fact_baseline_forecast[amount] × sign )  -- latest run for as-of period
Action Contribution := Σ realized actual_effect (closed months) + Σ outlook_effect (open months)
                       -- adopted Actions only; a Proposed Action never enters the Forecast
With Actions        := [Baseline No Action] + [Action Contribution]            -- option ②
Included Factors    := Σ app_factor_amount where factor is included
Landing             := [With Actions] + [Included Factors]                      -- option ③
Landing vs Budget   := [Landing] - [Budget Annual]
Other Unidentified  := [Variance YTD] - Σ Point impacts (current snapshot, org level)
Other Unidentified (Month) := [Variance Month] - Σ impact_month (A-01 table)
-- B-01 / B-02
Cost of Sales       := [Revenue] - [Gross profit]                               -- not a Metric; derived
Prior Year          := CALCULATE ( [Actual], same fiscal months of the previous year )
Forecast Confirmed  := Σ app_forecast_version_monthly ( COALESCE ( actual, forecast ) )
                       -- latest confirmed version of each leaf org as of the selected month;
                       -- full-year total = Landing of F-01. Exists by organization × month × Metric only.
```

**B-01 / B-02 dimensions:** division, department (`dim_organization`), quarter, month (`dim_fiscal_period`),
region, customer (`dim_customer`), product category, product (`dim_product`), account class, account
(`dim_account`), scenario (Actual, Budget, Prior year, Forecast confirmed). Customer and product exist only
on revenue and standard cost-of-sales rows; other rows show as "(not allocated)". The confirmed Forecast is
not available by customer, product or account.

**RLS:** role `OrgScope` filters `dim_organization` to rows whose `org_path` starts with any
`org_path` in `app_user_org_scope` for the signed-in user (`app_user` matched by `USERPRINCIPALNAME()` → upn, or by object ID; see §4.1), active users only. All app tables relate through `org_id`.

## 6. Reconciliation tests (must pass in mock and production)
1. Σ leaf org metrics = company metric (no double counting).
2. Company variance per Metric = Σ parent Point impacts + Other.
3. Parent Point impact = Σ child Point impacts.
4. `OP = GP − SGA` for actual, budget, baseline, landing.
5. `Landing = Baseline + Action contribution + Included Factors`; the monthly layers (baseline / with Actions / landing) add up to the FY figures.
6. Company Forecast = Σ latest confirmed org versions.
7. A-03 / A-04 / A-05 / F-01 Action totals are identical for the same scope (all adopted Actions incl. completed / stopped), and the A-04 monthly bars add up to the year-end outlook.

8. B-01 / B-02 agree with the other screens for the same scope: Actual and Budget = A-01 KPI values; any dimension breakdown adds up to the Metric total; Forecast confirmed (full year) = F-01 landing of the confirmed versions; the Action progress report = A-03 totals.

## 7. Mockup implementation notes
- `mockup/tools/generate-mock-data.mjs` writes every table above to `mockup/data/<table>.json` (and a `mock-db.js` bundle) and **fails if any §6 reconciliation breaks**.
- `mockup/js/measures.js` implements the §5 measures in JavaScript; it is the reference for the DAX implementation and its results are the expected values for semantic-model tests.
- Mockup writes (Adopt / Reject / Hold / Cancel, new Actions) mutate the in-memory tables the same way the production User Data Functions should (append-only decisions, audit events, override notices). Progress updates (A-03) follow the rule in §4.3.

## 8. Open source-mapping items (TBD)
| Item | Status |
|---|---|
| Glasiaous API P&L columns → `slv_pl_line` | Pending working-table column list |
| Customer / product codes in P&L rows | Unknown |
| Budget source and grain (account vs Metric) | Unknown |
| Organization hierarchy source | Unknown |
| Account → Metric mapping owner | Unknown |
| Archive of replaced working table | Proposed `raw_glasiaous_pl_archive` |
