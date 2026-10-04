Provider fixture provenance
===========================

Verified on 2026-09-30 with ordinary Node.js `fetch` and native HTTP/2 for OLX (no cookies, CAPTCHA solving, login or proxy rotation).

* `domria-search.html`: minimal public `window.__INITIAL_STATE__.catalog.parsedParamsCatalog.queryStrNewDesign` shape from https://dom.ria.com/uk/arenda-kvartir/odessa/ . Catalog HTML ignores the sorting query; the provider uses the public `/node/searchEngine/v2/` endpoint called by the site's own search UI with `sort=created_at`, zero-based pages, and the catalog's geographic filters. Verified response includes `count` and integer `items` IDs.
* `domria-detail.html`: reduced structure from an ordinary public long-term apartment listing. Seller/account data removed; description replaced with a short synthetic example. Detail fields and gallery URL structure were verified live.
* `lun-search.html`: reduced Next.js Flight and JSON-LD structure from https://lun.ua/rent/odesa/odeski-tradytsii?sort=insert_time . Seller/contact data removed; descriptions replaced with synthetic examples. Verified page 2 returns different listings. The source JSON-LD reverses latitude/longitude; use the Flight card's GeoJSON `[longitude, latitude]` instead. LUN currently serves rentals on `lun.ua/rent/...` directly.
* `lun-detail.html`: reduced detail-card structure with a synthetic Flight text reference to test long description decoding and hydration after process restart.
* `olx-search.html` and `olx-detail.html`: synthetic compatibility fixtures. Live OLX search and detail parsing were subsequently verified using native HTTP/2, including the double-serialized public `window.__PRERENDERED_STATE__` data. The site's CDN rejected the earlier HTTP/1.1 requests; the HTTP/2 transport preserves the same identifying User-Agent and normal TLS verification. Blocked responses still raise errors.
* `domria-features.html`, `domria-verification.html`, `lun-features.html`, and `olx-features.html`: reduced public structures for property characteristics, equipment, rental conditions, outage services, and actual inspection status. These fixtures omit seller accounts and contact details. Verified DOM.RIA IDs: 34978875 and 34953006; LUN detail ID: 4727417064; OLX reference: ID10cuGZ. Unrelated developer sales terms and inferred benefits from free descriptions are intentionally excluded.

End-to-end read-only checks: DOM.RIA and LUN each returned 30 Odessa references across two pages; DOM details and LUN cards contained titles, prices, city, descriptions and galleries. For the precise Одеські традиції search, the first three rentals on each source matched the default city/complex filter and had multiple photos. No Telegram messages were sent during these checks.

Presets for Odessa, Kyiv, Lviv, Dnipro and Kharkiv have verified DOM.RIA and LUN HTTP 200 search URLs. OLX preset paths use the public long-term rental URL convention; Odessa search and details have been verified live over HTTP/2.

* `proxy-test-cert.pem` / `proxy-test-key.pem`: throwaway self-signed pair (CN/SAN `dom.ria.com`, `www.olx.ua`) used only by `tests/proxy-transport.test.js` for a local TLS server behind a local test proxy. Not a secret; never used outside tests.
