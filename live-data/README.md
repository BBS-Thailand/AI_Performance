# live-data — connects the mockup to the sm_aims semantic model

Builds `mockup/js/live-data.js` (committed, so the Fabric deploy needs no build step).

| When the app runs… | What happens |
|---|---|
| on the Fabric app host (`*.fabricapps.net`), or with `?live=1` | Signs in with Fabric (embedded hand-off, or a **Sign in with Fabric** button for the popup flow), reads 16 financial tables from `sm_aims` through the Rayfin connector `sm_aims` (DAX, as the signed-in user), replaces the simulated copies in `MOCK_DB`, rebuilds the measures, then starts the app. A badge bottom-left shows **Data: live · sm_aims** (and **· matches mock** while Fabric holds the mock data). |
| anywhere else (local file, GitHub Pages) | Starts at once on the simulated data, exactly as before. |
| if sign-in or a query fails | Shows the error message, with **Try again** and **Continue with simulated data** (badge **Data: simulated**). |

Live tables: `dim_organization`, `dim_organization_text`, `dim_fiscal_period`, `dim_metric`, `dim_account`,
`account_metric_map`, `dim_customer`, `dim_product`, `dim_scenario`, `org_metric_applicability`, `fact_financial`,
`fact_baseline_forecast`, `ml_model_run`, `ml_driver_sensitivity`, `ml_forecast_range`, `dim_forecast_driver`.
Insights, Actions, Factors, forecast versions, AI text and chats stay simulated until the app database exists.

## Build

```
cd live-data
npm install
npm run build
```

Packages are pinned to 2.1.0, the version of the Rayfin CLI in `rayfin/.lockfile.json`. Connection values are read at
run time from the `rayfin.config.json` that `rayfin up` writes into the hosted folder; the build also embeds fallback
values from `rayfin/.deployments.json` (git-ignored; all of them are public, including the publishable key).

## Checked before the first deploy

- `rayfin connector invoke sm_aims executeQuery` returned the tested values (OP Actual / Budget YTD Jun 2027 = 86 / 98).
- The conversion code turned real connector output for `dim_fiscal_period`, `fact_financial` and `ml_model_run`
  into rows identical to `mockup/data/*.json`.
- `index.html` locally: starts as before. With `?live=1` off Fabric: shows the connection error and continues on
  simulated data without JavaScript errors.

Not proven until deployed: the delegated route through the deployed app (Rayfin: a CLI query does not prove it).
