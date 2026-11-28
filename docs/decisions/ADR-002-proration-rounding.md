# ADR-002: Integer-Floor Proration & Downgrade Scheduling

## Context
When businesses upgrade, downgrade, or add/remove staff seats mid-month, charging must be fair and mathematically deterministic down to the exact cent.

## Decision
1. All monetary values are strictly represented in integer cents (e.g. Starter = 2000 cents, Team = 5000 cents).
2. **Rounding Rule**: `Math.floor()` (truncate down) is applied to both unused credits and prorated costs.
3. **Downgrade Policy**: Downgrades and seat reductions are scheduled for the end of the current billing cycle. No partial cash refunds are issued mid-cycle.
4. **Immutable Ledger**: Every charge, credit, and renewal is appended to a tamper-proof `ledger` table.

## Consequences
- **Positive**: Zero floating point drift; 100% predictable invoices.
- **Positive**: Complies with standard B2B SaaS practices (Stripe, Slack, Linear) by deferring downgrades to cycle renewal.
