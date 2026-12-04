# ADR 0004: Lock and schedule writes ("Charger lock", "Charge now")

- Status: **Accepted** (implemented in 0.7.0)
- Date: 2026-11-29
- Extends: [ADR 0002](0002-write-policy.md) (write policy), whose principles apply unchanged

## Context

Two more commands from the Home app: **lock the charger** (`Locked` 0/1) and **charge without waiting for the
schedule** (`Timer` 0/1). Both keywords are documented as writable by the V2C sheet (HTTP tab) and were already read
by the plugin. Before exposing them, each write was tested on a real charger (supervised, one authorization per
test): firmware 2.5.2.30, single-phase, dynamic control enabled.

## Observations (2026-11-29)

- `Locked` and `Timer` writes are accepted; every write answered `HTTP 200` `"OK"` and was confirmed at the first
  read-back (0.2 to 0.5 s); no write changed another field, except the effects below.
- `Locked 1`: the charger's LED turns red and the V2C app shows it locked. Unplugged, or plugged in outside the
  scheduled range: no other change. **While charging: the charge stops within 5 s**, state 1 (Connected), `Paused`
  stays 0, setpoint 0.
- `Locked 0`: plugged in outside the range with `Timer` 1: nothing starts. After a lock during a charge with
  `Timer` 0: **the charge resumes by itself** within 5 s, full power at about 10 s.
- **`Timer 0` with a vehicle plugged in outside the range starts a charge immediately** (state 2 at about 31 s, 6 A,
  then 32 A at about 62 s): in practice "charge now, ignore the range", like a forced charge from the V2C app, which
  also sets `Timer` 0.
- **`Timer 1` while charging outside the range stops the charge at once**, back to state 1, `Paused` 0.
- The V2C app's per-timer toggle and range are not affected by `Timer` writes and **do not reflect the `Timer`
  flag**; the range was never lost.
- Stopping a forced charge in the V2C app sets `Paused` 1 and `Timer` 1.
- Not tested: persistence of `Locked` and `Timer` after a charger restart; `Locked` with `Paused` 1.

## Decision

1. **Allowlist, hard-coded and frozen**: `{ Paused: [0, 1], Locked: [0, 1], Timer: [0, 1] }`, in the single write
   function of the client (`setPaused`, `setLocked`, `setTimer`). The write prefix exists once in `src/`; a test
   also checks `dist/`, and that `setLocked` and `setTimer` are named only in the client and the command controller.
2. **One option per charger and per command**, false by default, independent of `enableControl`:
   `enableLockControl` and `enableScheduleControl`. The client is write-capable when any control option is on; the
   command controller refuses a command whose option is off. An option turned off removes its tile.
3. **Same rules as pause and resume** (ADR 0002): only an explicit command from the Home app writes (never polling,
   startup, cache restoration or a configuration change); one write, confirmed by reading `RealTimeData` back,
   never retried; refused when the charger is offline, the cache stale, a command already being applied (**one
   command at a time per charger, whatever the keyword**) or less than 5 s after the previous write (shared by the
   three commands); the same value as the cache sends nothing. Not confirmed: the tile shows the value read and a
   warning is logged.
4. **"Charger lock"**: HAP `LockMechanism` (current state SECURED for `Locked` 1, UNSECURED for 0, UNKNOWN for an
   unexpected value; target SECURED writes `Locked=1`). Matter: a `DoorLock` (Homebridge 2.5's door lock server,
   without credential features). **Allowed during a charge** (it stops it); nothing is refused because of `Paused`
   (untested case, nothing assumed).
5. **"Charge now"**: HAP `Switch`, **On = `Timer` 0** (the charger charges at once when a vehicle is plugged in, or
   when it is), **Off = `Timer` 1** (it waits for the range set in the V2C app). Matter: an `OnOffOutlet` without
   measurement (Homebridge has no controllable on/off switch device type), shown as an outlet by the Home app.
6. **The tiles follow the value read**, including changes made in the V2C app or with the charger's button.
7. **Interactions**: while `Locked` is 1, pause, resume and Charge now are refused; the lock itself never is.
   Charge now never writes `Paused`, pause and resume never write `Timer`.
8. **Fault**: with `enableLockControl`, a locked charger is a wanted state: no `StatusFault` on the sensors, an info
   line at each transition. Without it, the 0.6.0 behaviour is unchanged (fault and warning).
9. **Matter tiles** exist only when the charger has its Matter accessories (`enableEnergy`, Matter enabled), like the
   outlet "Charger".

## Alternatives considered

- **Expose the tiles before testing the writes**: rejected; `Locked` during a charge and `Timer` 0 outside the range
  were unknown, and either may start or stop a charge.
- **A single option for every command** (`enableControl`): rejected; locking and the schedule have other risks than
  a pause, and a user may want one without the others.
- **Refuse a lock during a charge, or "Charge now" with no vehicle**: rejected; locking is a way to stop a charge,
  and `Timer` 0 is kept until a vehicle is plugged in.
- **A "Schedule" switch (On = `Timer` 1)**: "Charge now" (On = `Timer` 0) was chosen instead: its on state names the
  effect that starts a charge; the read-only sensor "Charging scheduled" already shows `Timer` 1.

## Consequences

- "Charge now" can start a charge at the peak rate, and the V2C app does not show it: the README says so.
- The Home app treats "Charger lock" as a lock (unlocking the iPhone, Siri confirmation): Apple's behaviour, not
  observed yet with this plugin.
- The development fake charger accepts the same writes but sets the field only: it simulates none of the effects
  above.
