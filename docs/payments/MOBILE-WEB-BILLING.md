# Mobile and web billing decision (research; no checkout implemented)

## Applicable store rules

**Apple App Store** (`developer.apple.com/app-store/review/guidelines`, rules 3.1.1 / 3.1.2 / 3.1.3):
- 3.1.1 requires In-App Purchase (StoreKit) for **digital content, features or subscriptions consumed inside the app**. A web checkout link/code that unlocks paid in-app features is a classic 3.1.1 rejection.
- 3.1.3(a) "Reader" exception is narrow: magazines, newspapers, books, audio, music, video, plus free-tier account creation and account management for existing customers; external informational link needs the External Link Account Entitlement (with US storefront specifics). Rota is a workforce scheduling tool, not a reader app.
- 3.1.3(b) multiplatform services allow access to items bought elsewhere only under strict conditions and generally still require IAP in the app. External purchase link programs are region/storefront-dependent and require entitlement/enrolment.
- Conclusion: **a native Flutterwave SDK/card form for a digital subscription inside the app would risk App Store rejection.**

**Google Play** (Play Console "billing choice"/alternative billing programs; changes effective 30 Jun 2026 in US/UK/EEA):
- Digital subscriptions normally use Google Play Billing. Newer programs permit alternative billing or external web links in enrolled markets, with transaction **reporting** obligations (from 1 Oct 2026 in the US) and a separated service fee (e.g. 10% subscription service fee; +5% only when using Play Billing). Programs and fees vary by region and enrolment; external links still carry a service fee.
- Conclusion: external/web checkout is **permitted under enrolment and reporting conditions**, not a blanket exemption; the app must not present an unenrolled bypass.

## Rota's model

Rota sells a digital workforce-management subscription whose entitlement is consumed in the native app (scheduling, teams, seats). It is not a physical good or real-world service, and it is not reader content. Therefore the store rules above apply to the paid entitlement.

## Recommendation (decision for approval, not implementation)

1. **Web checkout is the source of truth.** Host the purchase flow on the web (Flutterwave hosted link / web billing dashboard opened in the device browser). The native app never collects card data, never renders a payment confirmation, and never decides success.
2. **Entitlements sync server-side only.** Flutterwave `verif-hash` + transaction verification (`GET /v3/transactions/{id}/verify`) → payment intent → ledger + `subscriptions` + `teams`. The app reads its status from the server and offers "Manage subscription" / "Restore access" links to the web dashboard.
3. **Native in-app purchase remains a later, separate decision.** If StoreKit/Play Billing is added, receipts/webhooks must feed the **same** provider-independent subscription/ledger projection; do not create an app-local entitlement store.
4. **External purchase links are optional and conditional.** Only enable where the storefront/program permits it, with the required entitlement/enrolment and reporting; not part of Phase B.
5. **Deferred:** no checkout, no Billing screen wiring, no keys, no provider calls until USD sandbox evidence is supplied and this recommendation is approved.

This matches the existing README observation that direct processor checkout inside the native binary risks rejection, while web billing lets owners manage subscriptions and keeps mobile login/scheduling free.
