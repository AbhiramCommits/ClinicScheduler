// Load test for the double-booking invariant, run through nginx against the Compose stack.
//   same_slot: 200 users wait for a shared start time, then all book the same slot. 10 rounds.
//   mixed:     50 users search for a minute; one iteration in four also books a slot it found.
// scripts/load_test.sh runs this and then counts the rows in MySQL, which is the actual check.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const USERS = Number(__ENV.USERS || 200);
const ROUNDS = Number(__ENV.ROUNDS || 10);
const ROUND_SECONDS = 4;
const SPECIALTIES = ['Cardiology', 'Dermatology', 'Endocrinology', 'Gastroenterology',
  'Neurology', 'Orthopedics', 'Pediatrics', 'Psychiatry'];

const booked = new Counter('bookings_ok');
const conflicts = new Counter('bookings_conflict');
const other = new Counter('bookings_other');
const errors = new Rate('unexpected_errors');
const bookMs = new Trend('book_ms', true);
const searchMs = new Trend('search_ms', true);

// 409 is a correct answer to a lost race, so it does not count as a failed request.
http.setResponseCallback(http.expectedStatuses(200, 409));

const steady = Math.max(1, Math.round(USERS / 4));
export const options = {
  setupTimeout: '60s',
  summaryTrendStats: ['min', 'med', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    same_slot: { executor: 'per-vu-iterations', vus: USERS, iterations: ROUNDS,
      maxDuration: '5m', exec: 'sameSlot' },
    mixed: { executor: 'constant-vus', vus: steady, duration: __ENV.MIXED || '60s',
      startTime: `${ROUNDS * ROUND_SECONDS + 15}s`, exec: 'mixed' },
  },
  thresholds: {
    unexpected_errors: ['rate<0.01'],
    'book_ms{scenario:same_slot}': ['p(95)<60000'],
    'book_ms{scenario:mixed}': ['p(95)<60000'],
    'bookings_ok{scenario:same_slot}': [`count==${ROUNDS}`],
    'bookings_ok{scenario:mixed}': ['count>0'],
    'bookings_conflict{scenario:same_slot}': ['count>=0'],
    'bookings_conflict{scenario:mixed}': ['count>=0'],
    'bookings_other{scenario:same_slot}': ['count==0'],
    'bookings_other{scenario:mixed}': ['count==0'],
  },
};

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function search(params, token) {
  const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return http.get(`${BASE}/api/availability/search?${query}`,
    { headers: { Authorization: `Bearer ${token}` }, tags: { name: 'search' } });
}

function book(slot, token, patient) {
  const res = http.post(`${BASE}/api/appointments`, JSON.stringify({
    patientId: patient, patientName: 'Load Test', providerId: slot.providerId,
    slotId: slot.id, startTime: slot.startTime, endTime: slot.endTime,
  }), { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    tags: { name: 'book' } });
  bookMs.add(res.timings.duration);
  // Every scenario adds 0 to the counters it did not hit, so a zero is reported as a zero.
  booked.add(res.status === 200 ? 1 : 0);
  conflicts.add(res.status === 409 ? 1 : 0);
  other.add(res.status !== 200 && res.status !== 409 ? 1 : 0);
  errors.add(res.status !== 200 && res.status !== 409);
  if (res.status !== 200 && res.status !== 409) console.error(`booking: HTTP ${res.status} ${res.body}`);
  return res;
}

export function setup() {
  const login = http.post(`${BASE}/api/auth/login`,
    JSON.stringify({ email: 'staff@clinic.test', password: 'staff123' }),
    { headers: { 'Content-Type': 'application/json' } });
  if (login.status !== 200) throw new Error(`login failed: ${login.status}`);
  const token = login.json('token');
  // The contested slots sit past day 60; the mixed workload only searches days 1 to 40.
  const found = search({ from: `${day(60)}T00:00:00`, to: `${day(85)}T00:00:00`, page: 0, size: ROUNDS }, token);
  const slots = found.json('content');
  if (slots.length < ROUNDS) throw new Error(`only ${slots.length} open slots`);
  return { token, slots, start: Date.now() + 8000 };
}

export function sameSlot(data) {
  const round = exec.vu.iterationInScenario;
  const wait = data.start + round * ROUND_SECONDS * 1000 - Date.now();
  if (wait > 0) sleep(wait / 1000);
  const res = book(data.slots[round], data.token, `race-${round}-${exec.vu.idInTest}`);
  check(res, { 'loser sees DOUBLE_BOOKING_BLOCKED': (r) =>
    r.status !== 409 || r.json('error') === 'DOUBLE_BOOKING_BLOCKED' });
}

export function mixed(data) {
  const from = 1 + Math.floor(Math.random() * 30);
  const params = { from: `${day(from)}T00:00:00`, to: `${day(from + 7)}T00:00:00`, page: 0, size: 20 };
  if (Math.random() < 0.7) params.specialty = SPECIALTIES[Math.floor(Math.random() * SPECIALTIES.length)];
  const res = search(params, data.token);
  searchMs.add(res.timings.duration);
  errors.add(res.status !== 200);
  if (res.status === 200 && Math.random() < 0.25) {
    const slots = res.json('content');
    if (slots.length) {
      const slot = slots[Math.floor(Math.random() * slots.length)];
      sleep(Math.random());
      book(slot, data.token, `mixed-${exec.vu.idInTest}-${exec.scenario.iterationInTest}`);
    }
  }
  sleep(0.2 + Math.random() * 0.6);
}

export function handleSummary(data) {
  const out = {};
  for (const [name, m] of Object.entries(data.metrics)) {
    if (/^(book_ms|search_ms|bookings_|unexpected_errors|http_reqs|checks)/.test(name)) out[name] = m.values;
  }
  return { [__ENV.OUT || 'k6-summary.json']: JSON.stringify(out, null, 2) + '\n', stdout: '' };
}
