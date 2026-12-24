#!/usr/bin/env bash
# Runs load/booking.js against a running Compose stack, then checks the invariant in MySQL.
# Writes docs/bench/load_test.json and exits non-zero if any slot was double-booked.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
command -v k6 >/dev/null || { echo "k6 is not installed (https://k6.io)"; exit 1; }
set -a; . ./.env; set +a

CONTAINER="${MYSQL_CONTAINER:-clinicscheduler-mysql}"
OUT="${1:-docs/bench/load_test.json}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
sql() { docker exec -e MYSQL_PWD="$DB_PASSWORD" "$CONTAINER" mysql -N -B -u"$DB_USER" -e "$1"; }

BOOKED_BEFORE="$(sql "SELECT COUNT(*) FROM provider_db.availability_slots WHERE status='BOOKED'")"
APPTS_BEFORE="$(sql "SELECT COUNT(*) FROM appointment_db.appointments WHERE status='BOOKED'")"
K6_EXIT=0
OUT="$TMP/k6.json" k6 run --quiet load/booking.js || K6_EXIT=$?
[ -s "$TMP/k6.json" ] || { echo "k6 wrote no summary"; exit 1; }

DOUBLE="$(sql "SELECT COUNT(*) FROM (SELECT slot_id FROM appointment_db.appointments WHERE status='BOOKED' GROUP BY slot_id HAVING COUNT(*) > 1) d")"
APPTS="$(( $(sql "SELECT COUNT(*) FROM appointment_db.appointments WHERE status='BOOKED'") - APPTS_BEFORE ))"
RESERVED="$(( $(sql "SELECT COUNT(*) FROM provider_db.availability_slots WHERE status='BOOKED'") - BOOKED_BEFORE ))"

python3 - "$TMP/k6.json" "$OUT" "$DOUBLE" "$APPTS" "$RESERVED" "$K6_EXIT" <<'PY'
import datetime
import json
import sys

k6, out = json.load(open(sys.argv[1])), sys.argv[2]
double, appts, reserved, k6_exit = map(int, sys.argv[3:])
ok = sum(int(v["count"]) for k, v in k6.items() if k.startswith("bookings_ok{"))
result = {
    "timestamp_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    "database": {
        "double_booked_slots": double,
        "new_appointments": appts,
        "newly_reserved_slots": reserved,
        "bookings_confirmed_to_users": ok,
    },
    "k6_thresholds_passed": k6_exit == 0,
    "k6": k6,
}
with open(out, "w") as fh:
    json.dump(result, fh, indent=2)
    fh.write("\n")
print(json.dumps(result["database"], indent=2))
if double or not appts == reserved == ok or k6_exit:
    sys.exit("FAIL")
print("PASS: no slot double-booked, and every confirmed booking has one appointment and one reserved slot")
PY
