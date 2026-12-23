# External data sources for forecasting and suggestions

Checked 23 December 2026. Licence terms change; re-read them before going live. This is not legal advice.

No source makes a forecast perfect. External data helps only where it explains a change in demand that the shop's own history cannot, and each signal should be kept only if a backtest shows it lowers the error.

## Order of value

1. **Own data** (most important): till sales with timestamps and prices, promotions, stock-out periods, waste and markdowns, deliveries and real lead times. From POS and SAP.
2. **Calendar**: public and school holidays, paydays.
3. **Weather**: fresh, chilled, drinks, bakery.
4. **Local events**: only for stores near venues.
5. **Market trend and safety notices**: for review, not for daily order quantities.

## Weather

| Source | Commercial use | Notes |
|---|---|---|
| [Open-Meteo](https://open-meteo.com/en/terms) (**used today**) | Free tier: **no**. Paid plan needed | Paid plans keep the current code. Price is on their pricing page; not confirmed here. |
| [MET Norway Locationforecast](https://docs.api.met.no/doc/TermsOfService) | Yes, CC BY 4.0 | Free. Requires a User-Agent that names your company with a contact. Forecast only, so keep our own history. |
| [KNMI Data Platform](https://developer.dataplatform.knmi.nl/fair-use) | Yes; check each dataset's licence | Free with a key. Netherlands. Files rather than a simple per-location API, so more work. |
| [ECMWF open data](https://www.ecmwf.int/en/forecasts/datasets/open-data) | Yes, CC BY 4.0 | Raw model files. Too heavy for this app's size. |

## Holidays

| Source | Commercial use | Notes |
|---|---|---|
| [Rijksoverheid school holidays](https://opendata.rijksoverheid.nl/v1/infotypes/schoolholidays?output=json) | Yes, CC0 | Official. Responded on the check date; school years 2024-25 to 2029-30. Not yet connected. |
| [OpenHolidays](https://github.com/openpotato/openholidaysapi.data) (**used today**) | ODbL: attribution and share-alike | Community project, no service guarantee. |
| [Nager.Date](https://nagerholidays.com/legal/termsofservice) (**used today as fallback**) | **Needs sponsorship** | "For commercial purposes we require active sponsorship." |

## Local events

| Source | Commercial use | Notes |
|---|---|---|
| [Ticketmaster Discovery](https://developer.ticketmaster.com/support/terms-of-use/) | Doubtful | Terms bar deriving revenue from the API and limit caching. Get written permission first. |
| Entered by the store manager | Yes | Recommended for now. The `context_local_events` table exists and nothing fills it. |

## Market, products and food safety

| Source | Use | Notes |
|---|---|---|
| [CBS StatLine](https://www.cbs.nl/en-gb/our-services/open-data/statline-as-open-data) | Retail trend check | Free, CC BY 4.0. Monthly, so not for daily orders. |
| [Open Food Facts](https://openfoodfacts.github.io/openfoodfacts-server/api/) | Product categories and barcodes | ODbL share-alike; keep separate from licensed data. |
| [GS1 Data Link](https://www.gs1.nl/en/products-services/data-exchange/other/gs1-data-link/) | Authoritative product data | Paid licence. |
| [RASFF Window](https://food.ec.europa.eu/food-safety/rasff_en), NVWA warnings | Recall awareness | No official API found. Check by hand. |

## Recommended plan

1. Decide the weather provider before commercial use: pay Open-Meteo (no code change) or move to MET Norway (new provider, free).
2. Add Rijksoverheid school holidays and remove the Nager.Date fallback.
3. Let managers enter local events and promotions.
4. After a few months of real sales, learn weather and holiday effects per category from them. Today these are fixed rules (holiday uplift stays at 1.0 until someone sets it), and a backtest should decide which signals stay.
