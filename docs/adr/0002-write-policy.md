# ADR 0002: Write policy (pause and resume only)

- Status: **Accepted**; extended by [ADR 0004](0004-lock-and-schedule-writes.md) (0.7.0): the allowlist also has `Locked` and `Timer` (0 or 1), with
  the same principles
- Date: 2026-11-22

## Context

The local API writes with a plain GET: `GET http://<charger-ip>/write/<KeyWord>=<Value>` (V2C sheet, HTTP tab). Any
URL fetch can therefore change the charger, with no authentication. The charger may also change state on its own (a
charge was seen going from `Charging` back to `Connected` after 10 s, cause unknown).

Consequence: **a 2xx answer does not prove that a write took effect.** Only a reading of `RealTimeData` showing the
new value confirms it.

## Decision

1. **Allowlist, hard-coded and frozen**: `{ Paused: [0, 1] }`. The only public write is
   `LocalV2cClient.setPaused(boolean)`; the only possible URLs are `http://<host>/write/Paused=0` and
   `http://<host>/write/Paused=1`. The write prefix exists once in `src/`, guarded by a test that also checks the
   compiled `dist/`. Adding a keyword requires a new decision.
2. **Disabled by default**: per charger option `enableControl` (false). When off, the client is built without
   `allowWrites` (any write is refused with `V2C_WRITE_DISABLED`) and no control is exposed.
3. **Only an explicit command from the Home app writes**: `onSet` of the HomeKit outlet "Charging allowed", or the
   OnOff handlers of the Matter outlet "Charger", which call the same controller ([ADR 0003](0003-energy-over-matter.md)).
   Never polling, startup, cache restoration or configuration changes.
4. **Refusals** ("No Response"): charger offline, stale cache, a command already being applied (write or its
   verification), the charger disabled (`Locked` 1, since 0.6.0), or less than 5 s since the previous write. Same value as the cache: nothing sent. With HomeKit a
   refusal does **not** cancel the request: the Home app sends a refused request again and the first one accepted
   is applied. The 5 s rule limits the write rate; it is not a protection against an accidental tap.
   *Since 2026-12-03 ([ADR 0005](0005-slow-charger-tolerance.md))*: "offline" and "stale" mean no fresh reading
   (the same 90 s rule as the tiles; offline when the last read failed, stale otherwise): a failed last read alone no
   longer refuses a command. After a failed read, a value equal to the cache is written anyway (idempotent) rather
   than "nothing sent".
5. **Read-back verification**: after a 2xx, `RealTimeData` is read immediately, then up to 3 times 2 s apart, until
   `Paused` has the expected value. Confirmed: cache and Home app updated. Not confirmed: the Home app shows the value
   really read and a warning is logged. The verification runs in the background so that `onSet` answers within HAP's
   limits (it waits for the write answer only, 5 s timeout; 8 s since ADR 0005).
6. **No automatic retry**, ever: neither the write nor the command.
7. **Stale reads never overwrite a confirmed state**: a poll whose request started before the write is discarded,
   and the outlet keeps showing the requested value until the verification ends.
8. **Real writes during development are supervised**: each test write on a real charger is prepared (endpoint,
   value, expected effect, risks, return to the previous state, verification), done after reading the current state,
   and authorized for one test only.

## Disabled charger (0.6.0)

- While the charger reports `Locked` 1 (disabled), pause and resume are refused ("charger disabled"), from HomeKit and
  from Matter: the effect of a `Paused` write on a disabled charger was never tested. Nothing is sent. One write
  fewer, no new write.
- The HomeKit outlet has no fault indicator: the refusal ("No Response") and a warning in the log are what the user
  sees; the two occupancy sensors show a fault (`StatusFault`) while the charger is disabled. With HomeKit, the Home
  app sends a refused command again for a few seconds, so a command sent just before the charger is enabled again
  may still be applied.
- To revisit if a later version lets the Home app lock the charger: a charger locked on purpose should then no
  longer show a fault.

## Alternatives considered

- **Trust the 2xx answer**: rejected; the charger may not apply a write or may revert it.
- **Retry until confirmed**: rejected; repeated writes on an EV charger without understanding the failure are unsafe.
- **Verification inside `onSet`**: rejected; up to 4 reads 2 s apart exceed HAP's set timeout.
- **Expose more settings (Intensity, Locked, Timer...)**: deferred; each needs its own observation and decision.

## Consequences

- The plugin stays strictly read-only for every charger whose `enableControl` is off (default).
- A command can be refused; the user sees "No Response" in the Home app and a warning in the Homebridge log.

## Findings of the real tests

- Every write answered **HTTP 200, body `OK`** in about 100 ms and was **confirmed at the first read-back**.
- `ChargeState` stays `2` (state C) while paused at 0 W. "Charging" and `OutletInUse` therefore require
  state C, not paused and at least 100 W (`isActivelyCharging`), not state C alone.
- The plugin never writes `Timer`; the charger schedule is managed by the V2C app and the physical button. A manual
  start (V2C app or button) disables it (`Timer` 0) and a stop with the button re-enables it (`Timer` 1). A `Paused`
  write by the plugin left `Timer` unchanged (vehicle disconnected); its effect with a vehicle connected is unknown,
  as is the persistence of `Paused` and `Timer` after a charger restart.
- One tap in the Home app may send the same command several times within a second: same-value commands received
  while a command is applied (or within 5 s of it, cache already updated) are accepted without a second write.

Details: [docs/v2c-api-observations.md](../v2c-api-observations.md), section Writes.
