# Measured Results

Every number in this document comes from the captured output in `docs/bench/`:

| File | Produced by |
| --- | --- |
| `docs/bench/before.txt` | `./scripts/bench_search.sh` before `V3__availability_indexes.sql` |
| `docs/bench/after.txt` | the same command after `V3__availability_indexes.sql` |
| `docs/bench/concurrency.txt` | `./scripts/concurrency_test.sh` against both running services + MySQL |
| `docs/bench/load_test.json` | `./scripts/load_test.sh` (k6) through nginx against the Compose stack |

The database contained **200 providers**, **60,000 availability slots**, **50,799 OPEN slots**,
8 specialties, 5 clinic locations and a 90-day slot span (counts printed in both benchmark files).

## 1. Availability-search benchmark

Method: MySQL 8.0.46, fully seeded `provider_db`, engine-side timing inside a stored procedure.
Each shape runs **200 randomized queries after 20 unmeasured warmup queries**; latency is
milliseconds measured with `SYSDATE(6)` around the real query shape (same predicates,
`ORDER BY start_time, provider_id`, `LIMIT 20`). "Rows examined" is the sum of
`actual rows × loops` over every table-access node in `EXPLAIN ANALYZE`, printed by
`scripts/bench_search.sh` as `actual_rows_examined_total`.

Two shapes are measured because the API supports both:

- **Shape A (filtered):** `specialty=Cardiology`, `location=Downtown Clinic`, 30-day window.
- **Shape B (browse all):** no specialty/location filter, 30-day window — this is what the SPA
  requests when the user leaves the filters at "Any".

### Before / after

| Query shape | p50 before | p50 after | p95 before | p95 after | max before | max after | Rows examined before | Rows examined after | Winning index |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| A · filtered specialty + location | 0.225 ms | 0.211 ms | 0.284 ms | 0.256 ms | 0.378 ms | 0.294 ms | 800 | 605 | `providers (specialty, clinic_location)` |
| B · browse all | 8.042 ms | 0.055 ms | 8.421 ms | 0.067 ms | 9.415 ms | 0.095 ms | 60,020 | 40 | `availability_slots (status, start_time, provider_id)` |

Derived changes:

| Query shape | p50 improvement | p95 improvement | Rows examined reduction |
| --- | ---: | ---: | ---: |
| A · filtered | 6.2% faster | 9.9% faster | 24.4% fewer (800 → 605) |
| B · browse all | 99.3% faster (146×) | 99.2% faster (126×) | 99.93% fewer (60,020 → 40) |

### Winning plan excerpts (from `docs/bench/`)

Shape B, after indexing — ordered range scan instead of a full table scan, and the filesort is gone:

```
-> Covering index range scan on s using idx_slots_status_start_provider over
   (status = 'OPEN' AND '2026-12-24 00:00:00.000000' <= start_time < '2027-01-23 00:00:00.000000')
   (cost=6096 rows=30016) (actual time=0.228..0.229 rows=20 loops=1)
```

Shape B, before indexing — the same query scanned all 60,000 rows and sorted them:

```
-> Sort: s.start_time, s.provider_id  (cost=4297 rows=60032) (actual ... rows=20 loops=1)
    -> Table scan on s  (cost=4297 rows=60032) (actual time=0.296..6.1 rows=60000 loops=1)
```

Shape A, before indexing — providers were filtered by a full scan:

```
-> Table scan on p  (cost=20.8 rows=200) (actual time=0.016..0.0417 rows=200 loops=1)
-> Index lookup on s using uk_provider_start (provider_id=p.id), ...
```

Shape A, after indexing — the provider index returns only the 5 matching providers:

```
-> Covering index lookup on p using idx_providers_specialty_location
   (specialty='Cardiology', clinic_location='Downtown Clinic')
   (cost=0.841 rows=5) (actual time=0.011..0.012 rows=5 loops=1)
```

EXPLAIN JSON confirms the access-type change in `docs/bench/after.txt`:
shape B is `"access_type": "range"` with `"key": "idx_slots_status_start_provider"`; shape A is
`"access_type": "ref"` with `"key": "idx_providers_specialty_location"` (before: `"ALL"` / `"key":
null` for providers).

### Indexes applied (V3)

```sql
CREATE INDEX idx_slots_status_start_provider
    ON availability_slots (status, start_time, provider_id);
CREATE INDEX idx_providers_specialty_location
    ON providers (specialty, clinic_location);
```

The first version of the slots index did not change the filtered plan because MySQL correctly
prefers to filter the 5 matching providers first and probe `(provider_id, start_time)` for each.
The browse-all shape is where the composite index is the winning plan. With 200 providers, the
provider index hardly changes the filtered query.

## 2. Double-booking concurrency harness

`scripts/concurrency_test.sh` logs in as staff, takes 10 distinct OPEN slots, and fires **50
simultaneous `POST /api/appointments` requests** per slot with a fixed thread pool and a
`CountDownLatch`, against the real running appointment-service, provider-service and MySQL.
Each request uses a unique patient and the same slot/time.

| Slot | Provider | Start | Success | 409 conflicts | Other errors | Appointment rows |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 3899 | 13 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 4199 | 14 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 6599 | 22 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 7799 | 26 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 8099 | 27 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 8699 | 29 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 8999 | 30 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 10199 | 34 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 10499 | 35 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |
| 10799 | 36 | 2026-12-24T11:00 | 1 | 49 | 0 | 1 |

Aggregate printed by the harness (from `docs/bench/concurrency.txt`):

```
successful bookings : 10 (expected 10)
409 conflicts       : 490 (expected 490)
other errors        : 0 (expected 0)
appointment rows    : 10 (expected 10)
total wall time     : 1000ms
invariant           : PASS - exactly one winner per slot
```

This is the end-to-end proof: provider-service's `@Version` optimistic lock admits one reserve,
and appointment-service's `uk_slot_active` unique key makes the database the final authority
(50 requests, 1 row).

## 3. Load test

`scripts/load_test.sh` runs `load/booking.js` through nginx, then counts rows in both databases.

| | Same slot: 200 users, 10 rounds | Mixed: 50 users, 60 s |
| --- | ---: | ---: |
| Confirmed bookings | 10 | 1,186 |
| 409 conflicts | 1,990 | 4 |
| Other errors | 0 | 0 |
| Booking p50 / p95 / p99 | 130 / 1,132 / 1,162 ms | 6.9 / 10.9 / 14.5 ms |
| Search p50 / p95 / p99 | | 4.7 / 6.6 / 25.8 ms |

Double-booked slots: 0. New appointments, newly reserved slots and bookings confirmed to users: 1,196 each. An earlier
run had a same-slot p95 of 330 ms, so that tail varies from run to run.

## 4. Test counts and coverage

Measured from the Surefire/Failsafe reports in each service's `target/` directory, the Karma run,
and the JaCoCo `jacoco.csv` reports.

| Service / suite | Tests | Passed |
| --- | ---: | ---: |
| provider-service `AvailabilityServiceTest` (unit) | 7 | 7 |
| provider-service `ProviderControllerTest` (MockMvc) | 12 | 12 |
| provider-service `AvailabilitySearchIT` (Testcontainers) | 7 | 7 |
| provider-service `ConcurrencyIT` (Testcontainers, N=20) | 1 | 1 |
| **provider-service total** | **27** | **27** |
| appointment-service `BookingServiceTest` (unit) | 14 | 14 |
| appointment-service `AppointmentControllerTest` (MockMvc) | 10 | 10 |
| appointment-service `AuthControllerTest` (MockMvc) | 5 | 5 |
| appointment-service `BookingIT` (Testcontainers + WireMock) | 9 | 9 |
| appointment-service `ConcurrencyIT` (Testcontainers, N=20) | 1 | 1 |
| **appointment-service total** | **39** | **39** |
| **Angular / Karma / Jasmine** | **19** | **19** |

JaCoCo line coverage (all classes, from `target/site/jacoco/jacoco.csv`):

| Service | Lines covered | Line coverage |
| --- | ---: | ---: |
| provider-service | 190 / 230 | **82.6%** |
| appointment-service | 279 / 327 | **85.3%** |

Angular Karma coverage (`ng test --code-coverage`): statements 74.07%, branches 55.69%,
functions 60%, **lines 73.81%** (172/233).

The scaled-down `ConcurrencyIT`s enforce the same invariant in CI: 20 simultaneous bookings for
one slot produce exactly one winner and one row in Testcontainers MySQL.
