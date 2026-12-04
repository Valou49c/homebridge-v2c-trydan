# ADR 0005: Slow charger tolerance (no backoff, 90 s before "No Response")

- Status: **Accepted** (2026-12-03; implemented in 0.7.0)
- Date: 2026-12-03
- Decided by: the maintainer, after a diagnosis of the slow charger (2026-12-03)
- Supersedes: the backoff and the 3-interval staleness of ADR 0001 (polling) and ADR 0003 (Matter reachability),
  and the 5 s timeout of ADR 0002

## Context

Since 2026-12-03 the charger of the maintainer often appeared as "No Response" in the Home app. The diagnosis
(collected on the Homebridge host, analysed without any request from the development tools) found:

- **The charger answered badly at every level**, ICMP included: 11.7 % packet loss, round-trip time 6.6 ms at best,
  5.8 s on average and 18 s at worst. HTTP reads of `RealTimeData` failed 49 times out of 101 (5 s timeout), as often
  with a reused connection as with a new one; the successful ones took 3 s (median), up to 7.8 s. Before, the charger
  answered in 100 to 370 ms. The cause is outside the plugin (network path or the charger's Wi-Fi); the Node.js
  version, the HTTP keep-alive and Homebridge are not involved.
- **The plugin amplified it.** After a failed read, the next attempt came after 2 intervals, then 4, 8, 16 (20, 40,
  80, 160 s with the default 10 s interval), up to 5 min. The tiles showed "No Response" as soon as the last
  successful reading was 3 intervals old (30 s). With one read in two failing, this gave **124 outages and about 70 %
  of the time "No Response" over 6.5 hours**, although the charger answered half of the requests. The outage
  durations matched the backoff steps exactly (20, 65, 150, 316, 621 s ...).
- The backoff was designed for a quota (cloud API, 1,000 calls/day). The local HTTP API has no quota.
- Each failed read logged a warning (`charger unreachable, now offline`) and each success after it an info line:
  248 lines in 6.5 hours for a charger that mostly worked.

## Decision

1. **No backoff.** After a failed read, the next attempt comes **one polling interval** after the end of the
   failed one, as after a success. Still one request at a time: the next one is planned only when the previous one
   has ended (success, error or timeout).
2. **"No Response" after 90 s.** The last successful reading stays valid for `staleAfterMs(interval)` =
   **max(3 intervals, 90 s)** (90 s for intervals of 5 to 30 s; unchanged beyond). This single function decides the
   HomeKit "No Response", the Matter "no measurement" and unreachability (the same instant, with a timer), and the
   refusal of commands for a stale cache. With the default interval and the observed charger, "No Response" now
   needs about 5 to 6 failed reads in a row.
3. **8 s timeout** for reads and writes (was 5 s): many answers came between 4 and 5 s. A write still answers the
   HomeKit `onSet` before HAP-NodeJS gives up on it (9 s). The read-back of a command (1 immediate read, then up to
   3 reads 2 s apart) can now take up to about 38 s instead of 26 s; no other delay depends on it (the window of a
   late application, 60 s, starts at its end).
4. **Logs.** A failed read is logged at debug level only (reason and next attempt). `charger unreachable, now
   offline (reason)` is a warning only at the first failed read after the last reading became stale, that is when
   the tiles show "No Response" (at most one interval and one timeout after that moment); `charger back online`
   (info) follows only such a warning. At startup, `charger not reachable yet` stays at info and the first answer
   logs `charger online`. The 30 min warning is unchanged.

5. **Commands follow the same rule as the tiles** (decided 2026-12-03, after the first implementation): a command is
   accepted while the last reading is fresh, even if the last read attempt failed. Without a fresh reading it is
   refused, `OFFLINE` when the last attempt failed, `STALE` otherwise (never read yet, or a reading discarded after a
   write). When the last attempt failed, the cached value can be up to 90 s old: a command equal to it is **written
   anyway** instead of "nothing sent" (the `Paused`, `Locked` and `Timer` writes are idempotent). The other rules of
   ADR 0002 and ADR 0004 are unchanged: one write, never retried, confirmed by reading back; one command at a time;
   5 s between two writes; pause, resume and Charge now refused while the charger is disabled.

Not changed: **energy** is still not integrated over a gap longer than 3 intervals (`maxGapMs`): a missing reading
is not filled in.

## Consequences

- With a slow charger, the tiles keep their values; displayed values (state, powers) can be **up to 90 s old**
  (3 intervals if longer) before "No Response".
- A charger that is really off is shown "No Response" after 90 s instead of 30 s (default interval), and is read
  every 10 s instead of every 5 min: on a LAN this costs nothing, and its return is seen within one interval.
- With such a charger a command is accepted as long as the tiles show values; it may be written although the charger
  already had that value, and it is more often not confirmed (late answers); it is never retried.
- The development fake charger has a `flaky` scenario (half of the requests answered after 10 s, the others after 0
  to 4.5 s) to check this behaviour without the real charger.
- The cause (the charger's network) remains to be fixed outside the plugin.
