# Rota: Comprehensive Security Specification (`SECURITY.md`)

This document outlines the security architecture, threat model, authorization controls, and secret management policies for the **Rota** mobile shift scheduling platform.

---

## 1. Client Bundle Secrets Audit (`EXPO_PUBLIC_` Exposure Proof)

Mobile applications are public client binaries. Anyone can unzip an `.apk` or `.ipa` bundle and inspect assets or strings. Therefore, **no private API keys, payment secret keys, or database credentials exist in the client repository or bundle**.

### Whitelisted Public Variables:
| Variable Name | Value Type | Purpose | Why It Is Safe to Expose |
|---|---|---|---|
| `EXPO_PUBLIC_API_URL` | Base URL (e.g. `https://api.rota.work`) | Specifies backend gateway destination | Public DNS endpoint; all endpoints require JWT authentication. |
| `EXPO_PUBLIC_PAYSTACK_PUBLIC_KEY` | Public Key (`pk_test_...`) | Initializes Paystack mobile SDK checkout form | Public by design. Can only initiate payment tokenization; cannot issue refunds, read customer records, or verify charges. |
| `EXPO_PUBLIC_APP_SCHEME` | URI Scheme (`rota://`) | Deep linking configuration | Public scheme registered with mobile OS for routing to shift swap screens. |
| `EXPO_PUBLIC_GOOGLE_CLIENT_ID` | Client ID (`*.apps.googleusercontent.com`) | Identifies Rota to Google's OAuth consent screen | Public OAuth 2.0 client identifier. Cannot sign tokens, access private scopes, or read database records without user consent. |
| `EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID` | Android Client ID (`*.apps.googleusercontent.com`) | Identifies Android Expo Go app to Google's native OAuth | Public OAuth 2.0 client identifier bound to Expo Go's SHA-1 fingerprint. |

> **Audit Proof**: Running `grep -r "SECRET" app/` returns 0 hits. All sensitive keys (`PAYSTACK_SECRET_KEY`, `DATABASE_PRIMARY_URL`, `JWT_ACCESS_SECRET`, `REDIS_URL`) reside solely on the isolated Node.js backend.

---

## 2. Threat Model: 8 Core Vulnerabilities & Defenses

```mermaid
flowchart LR
    A["Attacker Vector"] -->|BOLA / IDOR| B["Tenant Isolation Guard"]
    A -->|Token Theft| C["Refresh Token Rotation + Family Revocation"]
    A -->|Fake Webhook| D["HMAC-SHA512 Signature Check"]
    A -->|Credential Stuffing| E["Redis Rate Limiter"]
    B --> DB["PostgreSQL Multi-Tenant DB"]
    C --> DB
    D --> DB
    E --> DB
```

### Threat 1: Broken Object-Level Authorization (BOLA / IDOR)
- **Threat Vector**: An authenticated user changes `team_id` or `shift_id` in Postman to access another company's staff list or delete a competitor's shifts.
- **Defense**: Server-side tenant isolation middleware (`enforceTenantIsolation`). The user's `team_id` is derived strictly from the cryptographically verified JWT payload, not the client's request payload. Every database query enforces `WHERE team_id = $authTeamId`. Staff attempting to delete shifts receive `403 Forbidden` verified by automated integration tests.

### Threat 2: Refresh Token Theft & Session Replay
- **Threat Vector**: A refresh token is stolen from a compromised device or network transit and reused by an adversary.
- **Defense**: **Refresh Token Rotation (RTR) with Family Tracking**. Each refresh token is single-use. When used, it is revoked and a new token in the same family is issued. If a revoked token is ever presented again, the backend detects theft, invalidates the **entire family**, and forces an immediate re-login across all sessions.

### Threat 3: Insecure Client-Side Token Storage
- **Threat Vector**: Storing JWTs in React Native `AsyncStorage` (unencrypted SQLite file on the device filesystem) allows root users or backup malware to extract tokens.
- **Defense**: All authentication tokens are stored exclusively using `expo-secure-store`, which interfaces directly with Android KeyStore (AES-256 GCM) and iOS Keychain (hardware Secure Enclave).

### Threat 4: Webhook Signature Forgery & Subscription Spoofing
- **Threat Vector**: An attacker crafts a fake `charge.success` HTTP POST request to `/api/webhooks/paystack` to obtain free subscriptions.
- **Defense**: Mandatory HMAC-SHA512 verification. The raw request buffer is hashed using `PAYSTACK_SECRET_KEY` and compared against `x-paystack-signature` using `crypto.timingSafeEqual` to eliminate timing attacks.

### Threat 5: Payment Replay & Duplicate Billing Attacks
- **Threat Vector**: Intermittent mobile network connections cause the user or client app to retry payment initiation requests, resulting in double charges.
- **Defense**: Mandatory `Idempotency-Key` header on all billing requests. Handled via Redis atomic caching (`SET idempotency:<key> <response> NX EX 86400`). Duplicate requests within 24 hours immediately return the initial transaction response without re-executing payment logic.

### Threat 6: Credential Stuffing & Rate Exhaustion
- **Threat Vector**: Distributed botnets target `/api/auth/login` and `/api/auth/forgot-password` with dictionary attacks.
- **Defense**: Redis sliding window rate limiting. Authentication endpoints are throttled to a maximum of 5 attempts per 15 minutes per IP/email tuple. Exceeding limits triggers an immediate `429 Too Many Requests`.

### Threat 7: Database Connection Exhaustion (Valentine's Day Outage)
- **Threat Vector**: Traffic spikes cause each incoming request to open an unmanaged PostgreSQL connection, exceeding database connection caps and causing system-wide cascading failure.
- **Defense**: Explicit connection pooling capped at 20 clients with a 3,000ms acquisition timeout. Overloaded requests wait briefly in queue rather than crashing the database instance.

### Threat 8: Financial Ledger Tampering
- **Threat Vector**: Bugs or malicious database updates alter historical subscription charges or credit balances.
- **Defense**: Append-only immutable ledger table (`ledger`). The database user permissions disallow `UPDATE` and `DELETE` on the ledger table. Corrections are strictly inserted as new compensatory rows.
