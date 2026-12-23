# Progress

| Phase | Status |
| --- | --- |
| Remove the AI-generation note, re-verify the numbers | Done. Test counts, coverage and rows examined reproduced; search timings changed and were updated |
| Load-test the double-booking invariant | Done. 0 double bookings in 3,190 attempts (`docs/bench/load_test.json`) |
| Restructure the README | Done. "What I learned" is left to fill in |

Found on the way: a booking request could name any time and provider for a slot, which got around the rule that a
patient can't hold two bookings at the same time. The request is now checked against the reserved slot.

Known and not fixed: a cancelled slot can't be rebooked (see Limitations in the README).
