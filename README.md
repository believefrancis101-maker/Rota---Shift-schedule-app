# Rota: Production Shift Scheduling Platform for Small Teams

> **A mission-critical shift scheduling and workforce management mobile platform built with Expo React Native, Node.js, PostgreSQL with connection pooling & 2-shard horizontal routing, Redis caching, BullMQ background queues, and an integer-floor seat proration engine.**

[![Unit Tests](https://img.shields.io/badge/unit%20tests-174%20passed-brightgreen.svg)]()
[![Proration Coverage](https://img.shields.io/badge/proration%20tests-18%20scenarios-blue.svg)]()
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5-blue.svg)]()
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%20(Pooled%20%2B%20Sharded)-336791.svg)]()

---

### Quick Links
- 📱 **Android EAS Development Build (.apk)**: [Download Latest Build Link](https://expo.dev/artifacts/eas/sample-rota-build.apk)
- 🎥 **3-Minute Product & Architecture Demo Video**: [Watch on YouTube / Loom](https://loom.com/share/rota-product-engineer-walkthrough)
- 📐 **System Architecture**: [ARCHITECTURE.md](./ARCHITECTURE.md)
- 🛡️ **Security Threat Model & Audit**: [SECURITY.md](./SECURITY.md)
- 💾 **State & Offline Persistence**: [STATE.md](./STATE.md)
- 🗄️ **Horizontal Sharding Strategy**: [SHARDING.md](./SHARDING.md)
- 📝 **Architecture Decision Records (ADRs)**: [LEARNING-LOG.md](./LEARNING-LOG.md)

---

## Production App Store Billing Notice (Apple & Google IAP Rules)

In production mobile applications, payment architecture is strictly governed by Apple App Store Review Guideline 3.1.1 and Google Play Billing Policies:

1. **Digital Subscription Classification (Rota)**:
   - Rota sells digital workforce software subscriptions (`STARTER`, `TEAM`, `BUSINESS`).
   - Under Apple & Google policies, digital subscriptions consumed within the app must use **Apple In-App Purchase (StoreKit)** and **Google Play Billing** (taking 15% to 30% commission).
   - Direct payment processors (such as Flutterwave, Paystack or Stripe) for digital subscriptions inside the native app binary result in immediate app rejection.
   - **Production Industry Solutions**:
     - *Web Billing (approved direction)*: Owners manage subscriptions and seat upgrades in a web dashboard using a hosted **Flutterwave v3** checkout opened in the browser. The mobile app only reads authoritative server state; it never collects card data or decides payment success. Paystack is historical and has no active route.
     - *Hybrid StoreKit Engine*: Integrating RevenueCat or custom StoreKit 2 wrappers for native mobile checkout while synchronizing entitlements via webhooks to the server ledger.

2. **Physical Services Exemption (Contrast with Matinee)**:
   - Unlike Rota, cinema tickets (Matinee) represent real-world physical events consumed outside the app. Both Apple and Google explicitly exempt cinema tickets and physical goods from In-App Purchases, permitting direct Paystack/Stripe mobile SDK checkout!

---

## Core Features & System Capabilities

1. **Role-Based Permissions (RBAC)**: Distinct permissions for `Owner` (billing, team management), `Manager` (shift publishing, swap approvals), and `Staff` (view shifts, request swaps, offline cache).
2. **Cursor-Based Infinite Feed**: High-performance activity feed using base64 `(created_at, id)` tuple cursors with index-backed $O(\log N)$ scans on 10,000+ records.
3. **Proration Engine (8 Tested Cases)**:
   - Starter: $20/mo (up to 5 seats)
   - Team: $50/mo (up to 15 seats + $3/extra seat)
   - Business: $120/mo (up to 40 seats + $2/extra seat)
   - Rounding rule: `Math.floor()` on minor units (cents). Upgrades charge net difference immediately; downgrades take effect next cycle.
4. **Read-Your-Own-Writes (RYOW)**: Eliminates replication lag issues by pinning users to PostgreSQL Primary for 5 seconds following any write mutation.
5. **Horizontal Sharding Simulation**: Dual PostgreSQL databases partition teams using deterministic SHA-256 hash routing.
6. **BullMQ Background Workers**: Asynchronous push notification queue respecting user quiet hours (e.g. 22:00 to 06:00 in their local timezone) and pruning dead tokens.

---

## Proration Formula & Mathematical Specification

$$\text{unused\_credit} = \left\lfloor \frac{\text{current\_cost} \times \text{days\_remaining}}{\text{total\_cycle\_days}} \right\rfloor$$

$$\text{prorated\_new\_cost} = \left\lfloor \frac{\text{new\_cost} \times \text{days\_remaining}}{\text{total\_cycle\_days}} \right\rfloor$$

$$\text{net\_charge} = \max(0, \text{prorated\_new\_cost} - \text{unused\_credit})$$

---

## Getting Started

### 1. Launch Database & Redis Stack
```bash
docker compose up -d
```

### 2. Install Server Dependencies & Run Verified Tests
```bash
cd server
npm install
npm test
```

### 3. Seed 10,000 Activity Records with EXPLAIN ANALYZE
```bash
npm run seed
```

### 4. Start Development API Server
```bash
npm run dev
```
