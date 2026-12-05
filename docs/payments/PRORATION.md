# Rota proration

## Unchanged pricing / plan structure (USD cents)

| Plan | Base | Included seats | Extra seat | Seat policy |
|---|---:|---:|---:|---|
| `STARTER` | `2000` | `5` | `0` | fixed `maxSeatsHardCap=5`; no extras |
| `TEAM` | `5000` | `15` | `300` | extras allowed |
| `BUSINESS` | `12000` | `40` | `200` | extras allowed |

`old_price = calculateMonthlyCostCents(current.plan, current.seats)`; `new_price = calculateMonthlyCostCents(targetPlan,targetSeats)`. **Total period price = plan base + extras; classification uses total, not plan name.** Integer USD cents; no floating-point money. The USD constants remain the canonical current price book; future markets/pricing are data in `plan_prices(plan, country_code, currency, effective_from, base_amount_minor_units, extra_seat_amount_minor_units, minor_unit_digits)` in migration 014, so proration stays provider- and market-independent.

## Formula / rounding

`period_days = round((cycleEnd-cycleStart)/86400000)`, >=1. `days_elapsed = floor((asOfDate-cycleStart)/86400000)`. `remaining_days = clamp(period_days - days_elapsed, 1, period_days)`.

- `credit = floor(old_price * remaining_days / period_days)`
- `cost = floor(new_price * remaining_days / period_days)`
- `charge = max(0, cost - credit)`
- integer cents + `Math.floor`; no floats. Existing original `TRIALING/EXPIRED` fresh 30-day full-charge behavior retained.

Worked example `STARTER`,5,30d, change on 11th,20 left: `credit=floor(2000*20/30)=1333`; `cost=floor(5000*20/30)=3333`; `charge=2000`.

## Day counting

Period `[cycleStart,cycleEnd)`. UTC whole-day counting. **change day 1 => full `period_days` remaining**; **change on last day** (`cycleEnd-1ms` or `cycleEnd-day`, any time before end) => **1 day remaining**. `asOfDate==cycleStart`,`==cycleEnd-1ms` valid; `asOfDate<cycleStart`, `>=cycleEnd`, invalid dates, `cycleEnd<=cycleStart` invalid. `asOfDate==cycleEnd` invalid. `asOfDate` inside period only. `period_days` not partial-day time-of-day; `asOf` `cycleStart+...`. 

## Downgrade / seat reduction policy

- **Immediate** if `new_total > old_total`; **scheduled period end, no refund** if `new_total < old_total`; **no-op** if equal.
- **Upgrades and seat additions charge immediately. Downgrades and seat removals take effect at period end, no refund.**
- **Mixed-change rule:** compare `new_total` vs `old_total`. `Business->Team + seat` net higher immediate; `Team->Business + fewer seats` net lower scheduled. 
- `scheduledForNextCycle=true`, `chargeToday=refund=0`, `effectiveImmediately=false`, `newPlan/newSeats` returned for caller to apply at period end.
- **Second change in same period** uses current plan/seats after first; original `cycleStart/cycleEnd` passed by caller; `old_price` recomputed.
- **Scheduled downgrade / seat reduction safety** (`evaluateScheduledDowngradeSafety`, pure):
  - `occupiedSeats = occupiedSeats ?? activeSeats + pendingSeats`; counts **active + pending**, not just active.
  - `targetSeats` target seat limit; `currentSeats` current limit; no member removal.
  - **Reject at request** `phase=REQUEST` if `occupiedSeats > targetSeats` (`rejectAtRequest`, `blocked`, `reason=SEAT_LIMIT_EXCEEDS_TARGET`).
  - **At period end** `phase=PERIOD_END`: re-check. If `occupiedSeats > targetSeats`, `applyAtPeriodEnd=false`, `keepCurrentPlan=true`, `effectivePlan=currentPlan`, `effectiveSeats=currentSeats`, **do NOT apply**, `flagOwnerNotification=true`, `notification=OWNER_NOTIFICATION_REQUIRED` for **step 5**, `neverRemoveMembers=true`. Keep current plan. 
  - `calculateProration` also rejects scheduled reduction when explicit `activeSeats`,`pendingSeats`,`occupiedSeats` provided and `occupiedSeats>targetSeats`. 
  - **Default policy pending user confirmation:** request-time + period-end recheck, keep current, owner notify, no member removal.
- Existing `assertSeatCapacityAllowed` only plan hard cap; `mvp-hardening` uses `seats_limit`. **Full transactional race safety + `checkSeatCapacity` from Agent 1 still required** (see `PAYMENTS_INTEGRATION.md`); pure proration doesn't lock DB.

## Unit test table

`server/tests/proration.test.ts`. `cycleStart=2026-05-01`,`cycleEnd=2026-05-31`, `period_days=30`, `day=2026-05-11` unless stated. `credit/cost/charge` integers. `sched=scheduledForNextCycle`; `imm=effectiveImmediately`; `nop=no-op`. 

| Test | Inputs | credit | cost | charge | Policy |
|---|---|---:|---:|---:|---|
| worked example | STARTER5->TEAM15; 20d | 1333 | 3333 | 2000 | upgrade imm |
| Case1 trial | BUSINESS40 TRIALING->STARTER5 | 0 | 2000 | 2000 | fresh full imm |
| Case2 upgrade | STARTER5->TEAM15;20d | 1333 | 3333 | 2000 | upgrade imm |
| Case3 extra | TEAM15->TEAM18;15d | 2500 | 2950 | 450 | seat add imm; total 5900 |
| Case3 business | BUSINESS40->BUSINESS45 | n/a | n/a | n/a | `calculateMonthlyCostCents=13000`; `BUSINESS41=12200` |
| Case4 starter | STARTER5; no6 | n/a | n/a | n/a | no extras hard cap |
| Case4 extras | TEAM22/BUSINESS50 | n/a | n/a | n/a | allowed |
| Case6 downgrade | BUSINESS40->TEAM15;15d | 0 | 0 | 0 | sched; no refund |
| Case7 day1 | STARTER5->TEAM15;0d; `remaining_days=30` | 2000 | 5000 | 3000 | day1 full30; `charge=cost-credit`; imm |
| Case8 grace | failed+7d | n/a | n/a | n/a | grace evaluation |
| upgrade/downgrade | STARTER5->TEAM15 up; TEAM15->STARTER5 down;20d | up1333/down0 | up3333/down0 | up2000/down0 | up imm; down sched |
| seat add/remove | TEAM15->18 add; TEAM18->15 remove;15d | add2500/rem2500 | add2950/rem2500 | add450/rem0 | add imm; remove sched |
| last day | STARTER5->TEAM15; `cycleEnd-1ms`; `remaining_days=1` | 66 | 166 | 100 | last=1; `unused=floor2000/30`; `cost=floor5000/30=166`; `charge=166-66=100` |
| two changes | STARTER5->TEAM18 first; then ->BUSINESS40;20d | first1666/second3933 | first4916/second8000 | first3250/second4067 | second uses TEAM18 total5900; cycle unchanged |
| rounding | STARTER5->TEAM15;20d | 1333 not 1333.33 | 3333 not3333.33 | 2000 integer | floor |
| same price | TEAM15->TEAM15 | 0 | 0 | 0 | no-op imm not sched |
| invalid | outside period,`asOf==cycleEnd`,invalid dates,negative/noninteger seats | n/a | n/a | n/a | throw |
| mixed total higher | BUSINESS40->TEAM41;1d added total12000->12800 | computed floor | computed floor | >0 | **net higher imm, not downgrade** |
| mixed total lower | TEAM50->BUSINESS40; remove10 total15500->12000 | 0 | 0 | 0 | **net lower sched no refund** |
| scheduled safe req | BUSINESS40->TEAM15; active+pending16/15; reject at request | n/a | n/a | n/a | `occupied=16`, blocked/reject; target15 |
| scheduled safe req ok | active12+pending3=15 | n/a | n/a | n/a | ok |
| period end blocked | BUSINESS40->TEAM15; active14+pending2=16 | n/a | n/a | n/a | no apply; keep BUSINESS40; flag owner; no member removal |
| period end ok | BUSINESS40->TEAM15; active10+pending5=15 | n/a | n/a | n/a | apply TEAM15 |
| integrated request reject | BUSINESS40->TEAM15; active14+pending2 | n/a | n/a | n/a | `calculateProration` throws active+pending |

