# Fabric Lakehouse — mock data

Everything needed to create the AIMS gold tables in a Fabric Lakehouse with **simulated data**,
before the real accounting API is connected.

| Path | What it is |
|---|---|
| `mock-data/*.csv` | 23 tables (UTF-8, header row). Upload this folder to the Lakehouse. |
| `notebooks/01_load_mock_data.ipynb` | PySpark notebook: creates the Delta tables from the CSVs, checks row counts, and checks that the detail tables add up to the P&L. |
| `tools/generate-fabric-mock-data.mjs` | Generator. Builds the CSVs **and** the notebook from one table list. Run `node fabric/tools/generate-fabric-mock-data.mjs` from the repo root after changing it. |

## Tables

**Existing gold tables** (copied from the HTML mockup, see `docs/data-model.md` §3): `dim_organization`, `dim_organization_text`,
`dim_fiscal_period`, `dim_metric`, `dim_account`, `account_metric_map`, `dim_customer`, `dim_product`, `dim_scenario`,
`org_metric_applicability`, `fact_financial`, `fact_baseline_forecast`, `ml_model_run`, `ml_driver_sensitivity`,
`ml_forecast_range`, `dim_forecast_driver`.

**New: the five accounting API sources**

| API source | Lakehouse table | Grain | Adds up to (`fact_financial` actuals) |
|---|---|---|---|
| 1 Profit/Loss | `src_pl_report` (like the real API: report rows, `Indent` 0 headings, `TotalBL` / `Amount` / `Total`, sales + / costs −; period and department added from the request) → feeds `fact_financial` (scenario `ACT`) | month × department × account | `amount` (sign by account class) = `fact_financial` actuals |
| 2 Purchase | `fact_purchase` + `dim_supplier`, `dim_material` | voucher line (like the real API: `VoucherNo` PUR…, `RowNo`, `BasisVoucherNo` PO…; actual price only, USD + JPY amounts for imports) | `purchase_amount_jpy` − quantity × `dim_material.std_unit_price_jpy` = account 5030 (MF) |
| 3 Sales | `fact_sales` | voucher line (like the real API: `VoucherNo` SAL…, `RowNo`; quantity × unit price = amount) | `sales_amount_jpy` (excl. VAT) = 4010/4020, `cost_amount_jpy` (cost of goods out) = 5010, per org × customer × product × month |
| 4 Production (Inventory) | `fact_production` | voucher line (like the real API: `VoucherNo` PRO…, `RowNo`) | No P&L account. Trade pattern `prd01` RM to WIP = materials issued, `prd02` WIP to FG = products received, at standard cost; received quantity always covers sold quantity |
| 5 Expenses (Journal) | `fact_expense_journal` | journal line | `amount_jpy` = 6010–6050 per org × account × month |

Detail tables are in **whole JPY**; `fact_financial` stays in **JPY millions**. Actuals only (Apr 2026 – Jun 2027);
budget quantities do not exist yet. The data follows the Insight stories in the mockup (Customer B volume drop,
imported steel +9 % and three spot lots in May 2027, Line 1 yield 92.0 → 95.5 %, express freight, office cost reduction).

## Create the tables in Fabric (about 5 minutes)

1. **Create a Lakehouse.** In the Fabric workspace, **New item → Lakehouse**, name it `lh_aims`.
2. **Upload the CSVs.** Open `lh_aims` → in **Files**, select **… → Upload → Upload folder** → choose this repo's
   `fabric/mock-data` folder. You should see `Files/mock-data/` with 23 `.csv` files.
3. **Import the notebook.** Back in the workspace, **Import → Notebook → From this computer** →
   `fabric/notebooks/01_load_mock_data.ipynb`.
4. **Attach the Lakehouse.** Open the notebook → left panel **Lakehouses → Add → Existing lakehouse** → `lh_aims`.
   It must be the default (pinned) Lakehouse, because the notebook reads `Files/mock-data` relative to it.
5. **Run all.** The second code cell shows 23 rows with status `OK`; the last cell shows `difference = 0` for every account
   and prints *All detail tables reconcile with fact_financial.*
6. **Check.** Refresh the Lakehouse: **Tables** lists 23 tables. Running the notebook again replaces them (safe to repeat).

| If you see | Do this |
|---|---|
| `Path does not exist: Files/mock-data/...` | The folder was uploaded under another name or the Lakehouse is not the default one (steps 2 and 4). |
| `ROW COUNT MISMATCH` or a parse error | A CSV was changed or uploaded partially; upload the folder again. |
| Assertion *does not add up to fact_financial* | The CSVs come from different generator runs; regenerate and upload all of them. |

## Create the semantic model (about 5 minutes)

`notebooks/02_create_semantic_model.ipynb` (built by `tools/build-semantic-model-notebook.mjs`) creates the
Direct Lake semantic model **`sm_aims`** on `lh_aims`: 22 tables (all except `src_pl_report`), 35 relationships, 39 DAX measures in display folders
(P&L, Forecast, Sales, Purchase, Production, Expenses, Checks). It then refreshes the model and tests the measures:
company Actual / Budget YTD June 2027 must be REV 1,250 / 1,305, GP 301 / 315, SG&A 215 / 217, OP 86 / 98 (JPY M),
and the *Checks* measures must be 0.

1. Import `fabric/notebooks/02_create_semantic_model.ipynb` into the same workspace (as in step 3 above).
2. Attach `lh_aims` as the default Lakehouse (as in step 4 above).
3. **Run all.** The first cell installs `semantic-link-labs` (about 1 minute). The last cell prints
   *All measure tests passed.*
4. In the workspace, open **sm_aims** → **Open data model** to see the tables, relationships and measures.

Running it again **replaces** `sm_aims`, so make model changes in the builder script, not by hand.
Not in the model yet: Insights, Actions, Factors, forecast versions, AI comments and row-level security
(their tables will live in the app database).

| If you see | Do this |
|---|---|
| `Run notebook 01 first. Missing tables` | Notebook 01 has not run, or another Lakehouse is the default. |
| An error about XMLA or *read-write* | A Fabric admin sets **Admin portal → Capacity settings → (capacity) → Power BI workloads → XMLA Endpoint = Read Write**. |
| *Measure test failed* | Send the printed values to Claude; a formula or relationship needs fixing in the builder script. |
| The test cell says it cannot find a table, or the model has no data | The refresh was still running; wait 30 seconds and run the test cell again. |
