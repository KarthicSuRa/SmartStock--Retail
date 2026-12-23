# Forecast accuracy v2 — context lake, real signals and calibrated quantiles

This document describes the forecasting improvements added on branch
`feat/forecast-accuracy-context-v2`. It explains **what** now feeds the
forecast, **how** uncertainty is measured, and **what is still not claimed**.

The one-line summary: the planner now ingests real weather and calendar data,
uses it as a bounded correction instead of a hand-written multiplier, and
publishes P10/P50/P90/P95 with a rolling-origin backtest. It is still **not**
a trained ML model, and the accuracy numbers are only as honest as the data
that has actually been loaded.

---

## 1. What changed

| Area | Before | Now |
|---|---|---|
| Weather source | OpenWeather, required `OPENWEATHER_API_KEY`; 5 days | Open-Meteo (keyless) 16-day forecast + ERA5 archive + ensemble spread |
| Weather storage | one mutable row per store/day | append-only vintages in `context_weather_daily` |
| Holidays | Nager.Date public holidays, neutral uplift | OpenHolidays public **and school** holidays, Nager fallback, paydays |
| Local events | none | `context_local_events` (optional provider or manual entry) |
| Calendar math | multiply every event | strongest configured deviation only (no double counting) |
| Weather math | one temperature band for every SKU | category-aware, bounded ±20% proxy; legacy band preserved when category is unknown |
| History | 84 days, implicit 1000-row cap | 400 days, explicitly paged |
| Quantiles | P50/P90 with a fixed multiplier | P10/P50/P90/P95 from split-conformal residuals |
| Backtest | one 14-day holdout | rolling-origin folds; WAPE, bias, MASE, pinball, P10/P90 coverage |
| Accuracy storage | WAPE / bias / coverage | plus p10 coverage, pinball loss, interval width, backtest MASE/pinball |

New code:

- `supabase/functions/_shared/context/` — provider-neutral context modules.
- `supabase/functions/context-ingest/` — weather + calendar ingestion endpoint.
- `supabase/functions/_shared/forecast/baseline-forecaster.ts` — v2 baseline.
- `supabase/migrations/0800_context_lake_v2.sql`, `0810_quantile_forecasts.sql`.

---

## 2. Signals that affect supply and demand

Only signals that can be verified are ingested. Every row records its source,
and every missing signal is reported as `UNAVAILABLE` rather than guessed.

| Signal | Provider | Key needed | Horizon | How it is used |
|---|---|---|---|---|
| Temperature (max/min/mean, apparent) | Open-Meteo | no | 16 days + ERA5 past | bounded category-aware demand proxy |
| Precipitation / snowfall / wind / weather code | Open-Meteo | no | 16 days | rain/snow adjustment, rain-gear categories |
| Ensemble spread | Open-Meteo ensemble | no | 16 days | diagnostic only; reported, never converted to a multiplier |
| Public holidays | OpenHolidays, Nager.Date fallback | no | ~13 months | calendar event, neutral uplift |
| School holidays | OpenHolidays | no | ~13 months | calendar event, neutral uplift |
| Paydays | derived (configurable day, default 25th) | no | 12 months | calendar event, neutral uplift |
| Promotions | tenant ERP feed (`PROMOTION_FEED_URL`) | yes | configured | only when synced within 7 days |
| Local events | `context_local_events` (manual/partner feed) | depends | configured | configured uplift only |
| Retail seasons | `context_calendar_events` (`RETAIL_SEASON`) | no | configured | configured uplift only |

Not ingested in this phase, and deliberately not faked:

- supplier lead-time history (exists in `vendor_lead_time_stats`, not wired here),
- competitor pricing, markdowns and media spend,
- e-commerce traffic and basket mix,
- point-of-sale weather elasticity learned from the tenant's own sales.

---

## 3. Context lake schema

Migration `0800_context_lake_v2.sql` creates four tenant-scoped tables:

- `context_weather_daily` — one row per `(tenant, store, forecast_date, vintage_at, provider)`.
  Vintages are append-only so a later model can replay what was knowable at the
  time. `is_observed` distinguishes ERA5 ground truth from forecasts.
- `context_calendar_events` — public holidays, school holidays, paydays and
  retail seasons, scoped `NATIONAL`, `REGION` or `STORE`.
- `context_local_events` — stadium/arena/festival events near a store.
- `context_source_health` — freshness, row counts and last error per provider.

The legacy `weather_cache`, `holiday_calendar` and `promotional_calendar` tables
are still written for compatibility and read as a fallback. A healthy lake means
zero legacy reads in the hot path.

Migration `0810_quantile_forecasts.sql` adds `p10_qty`, `p95_qty`,
`interval_calibration`, `is_cold_start` and the accuracy columns (`p10_coverage`,
`pinball_loss`, `mase`, `interval_width`, `backtest_pinball_loss`,
`backtest_mase`).

---

## 4. Neutrality and anti-fabrication rules

These rules are enforced in code and should not be relaxed to make a demo look
better:

1. **Providers write facts, not commercial uplift.** Temperature, dates and
   event metadata come from a provider. `sales_uplift_factor` is written as
   `1.0` and is only changed by a business user.
2. **Missing = `UNAVAILABLE`, never neutral-by-accident.** A missing weather or
   calendar row leaves the multiplier at `1.0` **and** records the reason.
3. **Stale signals are rejected.** Weather older than 3 days and promotions not
   synced from ERP within 7 days are reported `STALE` and not applied.
4. **Calendar events do not compound.** If a public holiday falls inside a
   school holiday, the single largest absolute configured deviation wins. Two
   events are one demand event, not two multiplied ones.
5. **Weather is a bounded proxy.** Category-aware weather is clamped to
   `0.7–1.4`. Configured calendar/local uplift may reach `3.0`, and the final
   composite is clamped to `0.5–3.0`. A store-closed day is `0`, not clamped up
   to the floor.
6. **Ensemble spread is diagnostic.** A wide ensemble is reported so a human can
   see uncertainty; it is never turned into an invented uplift.
7. **No silent regressions.** If the lake is unreachable the planner falls back
   to the legacy cache, then to neutral with an explicit status.

---

## 5. Model (still explainable, still not ML)

`BASELINE_MODEL_VERSION = baseline-seasonal-ewma-v3`.

For each store-material-day:

```
p50 = level
    × weekdayFactor
    × annualFactor
    × contextFactor
    × trendFactor
```

- **Level** — EWMA over a 28-day window of deseasonalised, context-adjusted sales.
- **Weekday factor** — shrunk 56-day weekday means (sparse weekdays are pulled
  toward the overall level).
- **Annual factor** — damped Fourier harmonics (2 harmonics) fitted only when at
  least 200 usable days exist; otherwise neutral `1.0`.
- **Context factor** — validated weather × holiday × promotion × local-event
  multipliers for that date. Missing factors are neutral.
- **Trend factor** — damped half-window comparison, clamped to `0.7–1.4`.

Stockout days are **censored**, not treated as zero demand: they are imputed from
the current level and counted in `diagnostics.imputedStockoutDays`.

Why Fourier instead of a black-box model: it is auditable, needs no GPU, cannot
hallucinate a season from a fragment of a year, and gives any future ML model a
clear reference to beat.

---

## 6. Probabilistic calibration

V1 used one global uncertainty multiplier, which cannot be verified as
calibrated. V2 uses **split-conformal signed-residual calibration**:

1. Run rolling-origin folds. Each fold trains only on data before its test window.
2. Collect `(actual − p50) / max(0.5, p50)` from the older folds.
3. Take the 10th, 90th and 95th empirical quantiles of that residual ratio.
4. Apply those offsets to the newest model's P50.

Properties:

- Quantiles are ordered by construction: `p10 ≤ p50 ≤ p90 ≤ p95`.
- No distributional assumption (no Normal/Gaussian guess).
- Calibration is recomputed every run, so a regime change widens the band instead
  of silently keeping a stale multiplier.
- With too few residual samples the code falls back to `−0.30 / +0.30 / +0.45`
  rather than pretending to be calibrated.

`is_cold_start` is set when fewer than 56 days of history exist.

---

## 7. Backtest and accuracy gates

`forecastDemand` returns `backtest` metrics from the newest fold, with quantiles
calibrated only on older folds:

| Metric | Meaning | Direction |
|---|---|---|
| `wape` | weighted absolute percentage error of P50 | lower |
| `bias` | signed P50 error / actual | near 0 |
| `p10Coverage` | share of actuals ≤ P10 | target ≈ 0.10 |
| `p50Coverage` | share of actuals ≤ P50 | target ≈ 0.50 |
| `p90Coverage` | share of actuals ≤ P90 | target ≈ 0.90 |
| `pinballLoss` | mean quantile loss across P10/P50/P90 | lower |
| `mase` | MAE ÷ seasonal-naive (lag-7) MAE | < 1 beats naive |
| `naiveWape` | WAPE of the training mean baseline | reference |
| `intervalWidth` | mean `P90 − P10` | lower, given coverage |

Trust is judged on **weekly totals** (`_shared/forecast/lead-time-gate.ts`),
because an order covers total demand over the lead time. `demand-forecast`
re-forecasts each of the last 12 weeks from earlier days only and marks the run
`DRIFT` when any of these hold:

- weekly WAPE > 0.35;
- more than 5% worse than a plain 4-week average;
- the last two weeks are off by more than 20% and by more than twice the item's
  usual miss;
- daily `p90Coverage` over those weeks < 0.80.

With less than 16 weeks of history no verdict is stored and the reorder engine
uses the statistical formula. `backtest_wape` and `backtest_p90_coverage` hold
the weekly-gate values; the table above describes the daily backtest.

`forecast-evaluation` applies the same weekly check to **matured** forecasts
(at least 4 full weeks, without the 4-week-average comparison) and writes
`MEASURED` or `DRIFT`.

The thresholds were chosen on simulated demand and need checking on real sales.

> **Interpretation warning.** A backtest is evidence, not a guarantee. Do not
> quote accuracy numbers from a tenant with fewer than ~8 weeks of clean sales,
> and do not compare WAPE across tenants with different assortment granularity.

---

## 8. Operating it

### 8.1 Migrations

```bash
supabase db push          # applies 0800_context_lake_v2.sql and 0810_quantile_forecasts.sql
```

Migration 80 also adds the missing `stores.country_code`, `region_code`, `lat`
and `lng` columns (earlier migrations declared them inside a
`CREATE TABLE IF NOT EXISTS` that was a no-op) and backfills coordinates from
`analytics.dim_store` where a plant-code match exists.

### 8.2 Deploy

```bash
supabase functions deploy context-ingest
supabase functions deploy contextual-sync
supabase functions deploy demand-forecast
supabase functions deploy forecast-evaluation
```

### 8.3 First load

```bash
curl -X POST "$SUPABASE_URL/functions/v1/context-ingest" \
  -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"sync_type":"all","backfill_days":365,"include_school":true}'
```

`backfill_days` loads ERA5 actuals for historical context (useful for analysis;
the v2 model itself does not require it). `store_ids` can limit the run.

### 8.4 Scheduling

There is no scheduler committed in this branch. Wire these as Supabase Cron /
pg_cron jobs:

| Job | Cadence | Payload |
|---|---|---|
| `context-ingest` | every 6 hours | `{"sync_type":"weather"}` |
| `context-ingest` | daily | `{"sync_type":"holidays"}` |
| `contextual-sync` | daily | `{"sync_type":"promotions"}` |
| `demand-forecast` | daily (per active store-material) | `{"store_id":"…","material_id":"…","horizon_days":14}` |
| `forecast-evaluation` | daily | `{}` |

Weather every 6 hours keeps the 3-day freshness gate satisfied without hammering
the provider. A per-SKU daily forecast fan-out should be batched by the caller;
the function intentionally handles one store-material per request so a bad SKU
cannot fail a whole tenant.

---

## 9. Known limitations (do not overclaim)

1. **No learned elasticities.** Weather/calendar effects are bounded expert
   rules, not regressions trained on the tenant's sales. A future model should
   learn them and prove it beats this baseline.
2. **Backtest uses reconstructed context, not vintage replay.** Historical folds
   use the latest weather/calendar values in the lake. Real-world forecasts are
   less accurate than observed weather, so the reported backtest is mildly
   optimistic. The lake stores vintages so Phase 3 can replay them.
3. **No supply-side model.** Lead time is still a static configuration in the
   reorder engine; `vendor_lead_time_stats` is not consumed here.
4. **Historical stockout censoring depends on data the tenant may not retain.**
   `stock_baselines` stores the current snapshot per store-material, not a daily
   history. Censoring activates when the caller supplies `stockout` flags (the
   test suite does) or when a snapshot history exists; otherwise zero-sale days
   are treated as genuine zero demand. Retaining daily snapshots is a Phase 3
   data work item.
5. **No local-event provider is configured by default.** `context_local_events`
   is ready, but populating it needs a partner feed or manual entry.
6. **Open-Meteo licence.** The keyless endpoint is free for non-commercial use;
   confirm the commercial plan before production rollout.
7. **Promotions still need a verified ERP feed.** Without `PROMOTION_FEED_URL`
   the promotion factor is `UNAVAILABLE`/`STALE`, never invented.
8. **No per-SKU service levels (ABC/XYZ).** P95 is stored, but the planner's
   service level is still store-material configuration.
9. **Not an autonomous buyer.** Forecasts and recommendations remain suggestions
   with evidence and human approval gates.

---

## 10. Verification

```bash
npx -y deno test --no-lock --node-modules-dir=auto \
  supabase/functions/_shared/forecast/baseline-forecaster.test.ts \
  supabase/functions/_shared/reorder-engine/reorder-safety.test.ts \
  supabase/functions/_shared/context/context-multipliers.test.ts

npx -y deno check --no-lock --node-modules-dir=auto \
  supabase/functions/context-ingest/index.ts \
  supabase/functions/contextual-sync/index.ts \
  supabase/functions/demand-forecast/index.ts \
  supabase/functions/forecast-evaluation/index.ts \
  supabase/functions/reorder-engine/index.ts
```

The tests cover: category-aware weather, legacy temperature bands for unknown
categories, rain effects, non-compounding calendar events, closed stores,
neutral local events, bounded composites, regional scope matching, ordered
quantiles, annual-seasonality gating, stockout censoring, and rolling-origin
metrics.
