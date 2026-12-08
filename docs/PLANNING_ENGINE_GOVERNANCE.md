# Planning engine governance and safety rules

This document describes the current behaviour of the replenishment intelligence layer after the correctness/safety fixes. It is intentionally blunt about what the engine does not do: **there is no trained forecasting model yet**. The engine is a transparent, rule-based planner with explicit data-quality gates.

## 1. Where the logic lives

| Concern | File |
|---|---|
| Sales velocity and demand CV | `supabase/functions/_shared/reorder-engine/velocity-calculator.ts` |
| Weather / holiday / promotion / local-event factors | `supabase/functions/_shared/reorder-engine/context-multipliers.ts` |
| Weather + calendar ingestion | `supabase/functions/_shared/context/` and `supabase/functions/context-ingest/index.ts` |
| Safety stock and reorder point | `supabase/functions/_shared/reorder-engine/safety-stock-formula.ts` |
| STO vs external sourcing | `supabase/functions/_shared/reorder-engine/sto-optimizer.ts` |
| Staged PR creation | `supabase/functions/_shared/reorder-engine/procurement-generator.ts` |
| Orchestration and guards | `supabase/functions/reorder-engine/index.ts` |
| Context cache refresh | `supabase/functions/contextual-sync/index.ts` |
| Governance columns | `supabase/migrations/0770_reorder_governance.sql` |

## 2. Correctness rules now enforced

1. **No NaN decisions.** Safety stock uses `demandCoefficientOfVariation` (real demand variability from the velocity calculator) and `leadTimeVariabilityPct`. Invalid inputs throw instead of producing `NaN`.
2. **Correct variance formula.** `Var = (L+R)·σ_d² + d²·σ_L²`, where `σ_d = d·CV` and `σ_L = L·leadTimeCV`. This combines demand and lead-time uncertainty instead of inventing a single 20% figure.
3. **No double-counting.** Order-up-to target = `coverageDemand + safetyStock`, minus on-hand stock and minus quantities already on open staged PRs.
4. **No invented vendor or price.** If there is no active purchasing-info record with a vendor code, currency, positive lead time and positive contract price, the recommendation is blocked. `VEND-DEFAULT` / `Primary Wholesale Vendor` no longer exist.
5. **No fabricated context.** Weather comes from keyless Open-Meteo (16-day forecast, ERA5 archive, ensemble spread) and is stored as append-only vintages in `context_weather_daily`; the legacy `weather_cache` is still written for compatibility. Calendar data comes from OpenHolidays (public **and school** holidays) with Nager.Date as a fallback, plus derived paydays. A calendar supplies **dates**, not commercial uplift: `sales_uplift_factor` is written as neutral `1.0` and must be configured by a business user. Promotions require a configured `PROMOTION_FEED_URL` and a recent `synced_from_erp_at`; stale rows are ignored. Local-event impact scores are provider metadata, never converted into an uplift.
6. **Bounded multipliers.** Only applied factors multiply demand; missing/stale factors are neutral and recorded. Weather is clamped to `0.7–1.4`, calendar/local uplift to `0–3.0`, and the composite to `0.5–3.0`; a store-closed day is `0`. Calendar events are combined by the single strongest absolute configured deviation, never compounded.
7. **Opt-in automation.** `auto_reorder` must be explicitly `true` on the store-material config. Critical alerts are not auto-released unless `auto_release_critical` is explicitly enabled.
8. **Confidence gate.** Auto-staging requires an inventory confidence score at or above `min_confidence_score` (default 70) and no unreliable context signals.
9. **Human gate for STOs.** STO recommendations are never auto-staged; the SAP adapter refuses UB purchase orders.
10. **Auditable recommendations.** Every alert stores `forecast_explanation`, `model_version`, `confidence_score`, `data_quality`, `inbound_qty` and any `blocked_reason` in `reorder_alerts`.

## 3. Authentication

`reorder-engine`, `contextual-sync`, `context-ingest`, `demand-forecast`, `forecast-evaluation` and `calculate-velocity` now use `requireAuth` + `resolveTenantScope`. User callers cannot override their tenant through a request body or an unmatched `x-tenant-id` header. Service callers are allowed for scheduled invocation.

## 4. Forecast layer (phase 2, v2)

- `context-ingest` / `contextual-sync` load weather and calendar facts into the tenant-scoped context lake. Providers never write commercial uplift; missing signals stay `UNAVAILABLE`.
- `demand-forecast` generates **P10/P50/P90/P95** store-material-day forecasts with a deterministic seasonal baseline (`_shared/forecast/baseline-forecaster.ts`, model `baseline-seasonal-ewma-v2`): paged 400-day history, annual Fourier seasonality when ≥200 days exist, stockout censoring, and context-adjusted levels.
- Quantiles are calibrated with **split-conformal signed residuals** across rolling-origin folds, so the band widens when the model is wrong instead of reusing a fixed multiplier. With too little history the run is marked `is_cold_start` and falls back to conservative offsets.
- Backtests report WAPE, bias, P10/P50/P90 coverage, pinball loss, MASE, interval width and a naive-baseline comparison. `DRIFT` blocks automation when WAPE > 0.35, P90 coverage < 0.80, or the model fails to beat naive.
- `forecast-evaluation` measures **matured** forecasts against actual sales and writes `forecast_accuracy` (P10 coverage, pinball loss, interval width); `DRIFT` blocks automation.
- `reorder-engine` uses the quantile forecast **only** when its accuracy is within threshold; otherwise it falls back to the statistical z-score formula and says so in `forecast_source`.
- Schema: migrations `0780_demand_forecasting.sql`, `0800_context_lake_v2.sql`, `0810_quantile_forecasts.sql`.
- Full design and limitations: `docs/FORECAST_ACCURACY_V2.md`.

## 5. What is still missing (do not overclaim)

- No trained ML model. The baseline is deliberately transparent and must be beaten by any future model.
- No learning of promotion/holiday/weather uplift from actual sales; configured uplift and bounded proxies are reused.
- Backtests use reconstructed context, not point-in-time vintage replay. Treat reported accuracy as mildly optimistic until vintages are replayed.
- No supply-side model: lead time is still static configuration; `vendor_lead_time_stats` is not consumed by the reorder engine.
- No local-event provider configured by default; `context_local_events` is ready for a partner/manual feed.
- Open-Meteo's keyless endpoint is free for non-commercial use; confirm the commercial plan before production.
- No ABC/XYZ-driven per-SKU service levels.
- No auto-replenishment without human approval; this is deliberate.

A recommendation from this engine is a **suggestion with evidence**, not an autonomous buyer.

## 6. Tests

```bash
npx -y deno test --no-lock --node-modules-dir=auto \
  supabase/functions/_shared/reorder-engine/reorder-safety.test.ts \
  supabase/functions/_shared/forecast/baseline-forecaster.test.ts \
  supabase/functions/_shared/context/context-multipliers.test.ts
```

They verify finite safety stock, fail-fast validation, neutral handling of missing signals, stale-promotion rejection, multiplier capping, ordered and calibrated quantiles, annual-seasonality gating, stockout censoring, rolling-origin metrics, category-aware weather, non-compounding calendar events, and regional scope matching.
