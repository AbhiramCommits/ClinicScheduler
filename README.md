# ClinicScheduler

An appointment-scheduling system for a specialty practice: an Angular single-page app in front of two Spring Boot
services and MySQL. Patients or front-desk staff search open 30-minute slots and book one. The core of the project is
the double-booking rule: a slot can hold at most one active appointment, however many people submit it at once.

Java 21, Spring Boot 3.3, MySQL 8.0, Angular 20. Results were measured with the Docker Compose stack on a laptop.

## Results

### Double booking under load

k6 through nginx against the full stack (`docs/bench/load_test.json`), with 200 providers and 60,000 slots.

| | 200 users book the same slot, 10 rounds | 50 users search and book for a minute |
| --- | ---: | ---: |
| Booking attempts | 2,000 | 1,190 |
| Confirmed | 10 | 1,186 |
| Told the slot was taken (409) | 1,990 | 4 |
| Any other error | 0 | 0 |
| Booking latency p50 / p95 | 130 ms / 1,132 ms | 6.9 ms / 10.9 ms |
| Search latency p50 / p95 | | 4.7 ms / 6.6 ms |

No slot was double-booked. Afterwards the databases held one appointment and one reserved slot for each of the 1,196
confirmed bookings. An earlier run of the same test had a same-slot p95 of 330 ms, so treat that figure as rough.

A second harness skips nginx and fires 50 simultaneous bookings at each of 10 slots: 10 succeeded and 490 got a 409
(`docs/bench/concurrency.txt`).

### Search indexes

200 randomized queries per shape, timed inside MySQL (`docs/bench/before.txt`, `docs/bench/after.txt`).

| Query | Rows examined | p50 | p95 | Index |
| --- | ---: | ---: | ---: | --- |
| Browse all open slots | 60,020 → 40 | 8.04 → 0.055 ms | 8.42 → 0.067 ms | `availability_slots (status, start_time, provider_id)` |
| Specialty + location | 800 → 605 | 0.225 → 0.211 ms | 0.284 → 0.256 ms | `providers (specialty, clinic_location)` |

The browse query stops scanning and sorting the whole table, which makes it about 146 times faster. The filtered query
was already fast, and its index barely matters at 200 providers.

### Tests

| Suite | Tests | Line coverage |
| --- | ---: | ---: |
| provider-service (unit, MockMvc, Testcontainers) | 27 | 82.6% |
| appointment-service (unit, MockMvc, Testcontainers, WireMock) | 39 | 85.3% |
| Angular (Karma) | 19 | 73.8% |

CI runs all three suites, then builds the Compose stack and books a slot through it.

## How double booking is prevented

```
POST /api/appointments
  -> check the JWT and that the patient owns the booking
  -> provider-service: reserve the slot    OPEN -> BOOKED with @Version, or 409
  -> check the request against the reserved slot's provider and time, or 400
  -> INSERT appointment                    uk_slot_active, uk_patient_start
        duplicate key -> release the slot -> 409 DOUBLE_BOOKING_BLOCKED
```

1. **provider-service** uses optimistic locking, so only one of several concurrent reservations can commit.
2. **appointment-service** has unique keys on `slot_id` and on `(patient_id, start_time)`. The database has the last
   word even if the first layer lets something through, and a failed insert releases the reservation.

## Architecture

```
                    +-----------------------------+
                    |  Angular 20 SPA (web/)      |
                    |  standalone components      |
                    |  reactive forms, Router     |
                    |  JWT HttpInterceptor        |
                    +--------------+--------------+
                                   |
                 same-origin /api (dev proxy or nginx)
                                   |
          +------------------------+-------------------------+
          |                                                  |
          v                                                  v
+--------------------------+                     +---------------------------+
| appointment-service:8082 |  RestClient (HTTP)  |  provider-service:8081    |
| booking workflow         | ------------------> |  provider directory       |
| JWT issue + validation   |  reserve / release  |  availability search      |
| appointments table       |                     |  providers + slots        |
+------------+-------------+                     +-------------+-------------+
             |                                                 |
             v                                                 v
      MySQL appointment_db                             MySQL provider_db
      Flyway V1                                        Flyway V1..V3
```

Providers and slots are read-heavy, while appointments are write-heavy and own the constraints that settle booking
races. Splitting them costs a network hop and the reserve-then-release step above. More in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## How to run

```bash
cp .env.example .env
docker compose up --build      # http://localhost:8080
```

Compose migrates both schemas and seeds the data. Demo accounts: `staff@clinic.test` / `staff123` and
`patient@clinic.test` / `patient123`. `docker compose down -v` removes everything.

For local development, start only MySQL with `docker compose up -d mysql`, export `.env`, run `./mvnw spring-boot:run`
in each service and `npm ci && npm start` in `web/`, then open http://localhost:4200.

```bash
(cd services/provider-service && ./mvnw -B verify)        # needs Docker for Testcontainers
(cd services/appointment-service && ./mvnw -B verify)
(cd web && npm ci && npm run lint && npm test -- --watch=false --browsers=ChromeHeadless)

# With the stack up:
./scripts/smoke.sh
./scripts/load_test.sh          # needs k6; about two minutes
./scripts/concurrency_test.sh
./scripts/bench_search.sh       # drop the two V3 indexes first for the "before" numbers
```

Deployment notes for a single EC2 host are in [docs/DEPLOY.md](docs/DEPLOY.md).

## API

"Bearer" means `Authorization: Bearer <JWT>` is required.

### provider-service (`:8081`)

| Method | Path | Auth | Success | Error statuses |
| --- | --- | --- | --- | --- |
| GET | `/api/providers?specialty=&location=&page=&size=` | public | 200 paged providers | 400 (bad page/size) |
| GET | `/api/providers/{id}` | public | 200 provider | 404 |
| GET | `/api/providers/{id}/availability?from=&to=` | public | 200 open slots | 400 (missing/invalid/inverted range), 404 |
| GET | `/api/availability/search?specialty=&location=&from=&to=&page=&size=` | public | 200 paged open slots | 400 (missing/invalid/inverted range) |
| POST | `/api/availability/{slotId}/reserve` | Bearer | 200 slot `BOOKED` | 401, 404, 409 `SLOT_ALREADY_TAKEN` |
| POST | `/api/availability/{slotId}/release` | Bearer | 200 slot `OPEN` | 401, 404, 409 `SLOT_NOT_BOOKED` |
| GET | `/actuator/health` | public | 200 `{"status":"UP"}` | — |

### appointment-service (`:8082`)

| Method | Path | Auth | Success | Error statuses |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | public | 200 `{token, tokenType, expiresIn, user}` | 400 `VALIDATION_ERROR`, 401 `INVALID_CREDENTIALS` |
| POST | `/api/appointments` | Bearer; STAFF or owning PATIENT | 200 appointment | 400 `VALIDATION_ERROR`/`INVALID_BOOKING` (including details that differ from the slot), 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 409 `DOUBLE_BOOKING_BLOCKED`, 503 `PROVIDER_SERVICE_UNAVAILABLE` |
| GET | `/api/appointments?patientId=` | Bearer; PATIENT restricted to own id | 200 list | 401, 403 |
| GET | `/api/appointments/{id}` | Bearer; owner or STAFF | 200 appointment | 401, 403, 404 |
| DELETE | `/api/appointments/{id}` | Bearer; owner or STAFF | 200 `CANCELLED` | 401, 403, 404, 409 `APPOINTMENT_NOT_ACTIVE` |
| GET | `/actuator/health` | public | 200 `{"status":"UP"}` | — |

Example:

```bash
TOKEN=$(curl -s -X POST localhost:8082/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"staff@clinic.test","password":"staff123"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

curl -s "localhost:8081/api/availability/search?from=2030-01-01T00:00:00&to=2030-01-31T23:59:59&page=0&size=5" \
  -H "Authorization: Bearer $TOKEN"
```

## Validated and not validated

Validated: the double-booking rule under the load above, the index plans, every test suite, and the Compose stack from
a clean build.

Not validated: the EC2 runbook, more than one instance of either service, and behaviour when a service crashes in the
middle of a booking.

## Limitations

- Reserve-then-insert spans two services without a distributed transaction. If appointment-service dies in between, the
  slot stays `BOOKED` with no appointment. A reservation timeout and a reconciliation job would fix it.
- A cancelled slot shows as open but can't be booked again, because the cancelled row still holds the unique `slot_id`.
  A unique key that only covers active rows would fix it.
- Login is a demo: two users with passwords in the source and one shared JWT secret.
- Times have no time zone; the clinic's local time is assumed.
- One MySQL instance, no TLS, and synthetic data.

## What I learned

- **The database should have the last word.** Optimistic locking settles most booking races, but the unique keys are what guarantee
  the rule. In 3,190 attempts under load, no slot was booked twice.
- **Preventing a race is not enough if the request can lie.** A booking could name a different time or provider than its slot,
  which got around the rule against overlapping appointments. I now check the request against the reserved slot.
- **An index is worth what the query needs.** One index made browsing open slots about 146 times faster. The other barely
  mattered, because the filtered query was already fast with 200 providers.
- **Tail latency needs more than one run.** The same-slot p95 was 330 ms in one run and 1,132 ms in another, so I treat it as a
  rough figure.
- **Splitting services has a cost.** If one service dies between reserving and booking, the slot stays taken. I would add a
  reservation timeout next.
