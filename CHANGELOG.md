# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0, a minor version may contain breaking
changes; they are marked **Breaking**. 0.5.0 is the first version published on npm; the earlier ones were not
published.

## Unreleased

### Changed

- Development dependencies updated (no change for users).

## 0.7.0 - 2026-12-04

### Added

- Option `enableLockControl` (per charger, off by default): a HomeKit lock "Charger lock" ("Verrou de la borne",
  "Bloqueo del cargador") that locks (disables) or unlocks the charger. Locking during a charge stops it within a few
  seconds; unlocking lets it resume by itself (observed). While the charger is locked, pause, resume and "Charge now"
  are refused.
- Option `enableScheduleControl` (per charger, off by default): a HomeKit switch "Charge now" ("Charge immédiate",
  "Cargar ahora"). On: the charger charges without waiting for the schedule set in the V2C app, at once if a vehicle
  is plugged in, otherwise when it is; **this can cost more** (the charge may run at the peak rate). Off: it waits for
  the scheduled range again (a charge outside the range stops at once). The range is never changed; the V2C app does
  not show this setting; the switch follows the changes made in the V2C app or with the charger's button.
- Matter: only with energy over Matter (`enableEnergy`, Matter enabled), a Matter lock "Charger lock" and a Matter
  "Charge now", shown as an outlet by the Home app, each behind its option. **Warning**: "turn on all the outlets"
  then starts a charge through "Charge now" and resumes a paused charge through "Charger" ("turn off all the
  outlets" stops or pauses it); see the README.
- Each command is written once, confirmed by reading the charger back and never retried, with the rules of the pause
  (one command at a time per charger, 5 s between two commands). The plugin writes only `Paused`, `Locked` and
  `Timer` (0 or 1), each behind its own option; the settings form has the two new options.
- A "Donate" button in the Homebridge UI (`funding` in `package.json`), `.github/FUNDING.yml` and a "Support"
  section in the README, pointing to GitHub Sponsors. Support is optional and goes to the maintainer, not to V2C.

### Changed

- With `enableLockControl`, a charger locked on purpose is a normal state: no fault on "Vehicle plugged in" and
  "Charging", and an info line instead of the warning. Without the option, nothing changes.
- Logs: a failed read is logged at debug level only. `charger unreachable, now offline` is a warning only when the
  tiles become "No Response" (the last reading is stale), and `charger back online` follows only such a warning.
  After `charger not reachable yet` at startup, the first answer logs `charger online`.
- README: explains the limited accuracy of "House" during a charge (clamp precision; the plugin shows what the
  charger measures). The independence notice ("not affiliated with or endorsed by V2C") is now also at the top of the
  README, in the package description and in the settings form, whose header lists the three controls.
- Development only: the fake charger accepts `/write/Locked=0|1` and `/write/Timer=0|1` (that field only, none of the
  real effects) and has a scenario `flaky` (half of the answers after 10 s, beyond the timeout).

### Fixed

- A slow charger (Wi-Fi) no longer shows "No Response" so often (ADR 0005):
  - after a failed read, the next attempt comes one polling interval later, as after a successful one (the backoff of
    up to 5 min is removed);
  - the tiles and the Matter powers keep the last reading for **90 s** (or 3 polling intervals, if longer) instead of
    3 polling intervals (30 s by default); shown values can therefore be up to 90 s old, and energy is still not
    integrated over a gap longer than 3 polling intervals;
  - reads and writes time out after **8 s** instead of 5 s.
- Commands (pause and resume, lock, "Charge now"; HomeKit and Matter) are accepted while the last reading is fresh
  (less than 90 s, or 3 polling intervals), even if the last read failed; they are refused as "charger offline" only
  without a fresh reading. After a failed read, a command equal to the cached value is sent anyway (the cache may be
  old) instead of "nothing sent".

## 0.6.0 - 2026-11-29

### Added

- Alerts from values the charger already reports (read-only, nothing new is written to the charger):
  - clamp meter error (`SlaveError`): a warning when it appears (codes `04` and `05` only after 60 s) and a line
    when it ends; meanwhile the Matter "House" sensor shows "No Response" and counts no energy. Without
    `enableHousePower`, these lines are at debug level only and "House" is not affected;
  - charger disabled (`Locked`): a warning, a fault on "Vehicle plugged in" and "Charging", and pause and resume
    are refused;
  - states 4, 5 and 6: a warning; state 6 (ventilation required) now shows a fault too, like 4 and 5.
- Option `showSchedule` (per charger, off by default): read-only HomeKit sensor "Charging scheduled" ("Recharge
  programmée", "Carga programada"), detected while the charger's schedule is enabled.

### Changed

- The plugin is verified by Homebridge (verified on 2026-11-28); the README shows the badge.

### Fixed

- With no charger configured (`chargers` empty or absent), the cached HomeKit and Matter accessories are removed at
  start (one info line with their number); before, the tiles of a removed charger stayed in the Home app. When the
  chargers are all invalid (a typing error), nothing is removed, and the warning says how to remove them.

## 0.5.1 - 2026-11-28

### Fixed

- `config.schema.json`: required fields declared with the JSON Schema array form (Homebridge verification check).
- Tests that depended on the speed of the machine (write read-back, client timeout) are now independent of it.
- `package.json`: `repository.url` in the form npm expects (`git+https://…`).

## 0.5.0 - 2026-11-28

### Added

- Option `language` (platform, `en` by default, `fr`, `es`): names of the accessories and services the plugin
  creates. An unknown value gives `en` with a warning. Existing accessories and services keep their names, and UUIDs
  do not depend on names.
- A warning when a charger has not answered for 30 min (one per outage): check that it is powered and that its
  address has not changed (reserve it in your router). Observed after a power cut: the charger got another address.
- README: reserving the charger's address is an installation step; troubleshooting of a Matter bridge that does not
  start after a power cut (`Storage is locked by another process`, not the plugin); limitation: not tested with a
  solar installation or a home battery, `FVPower` and `BatteryPower` not exposed.
- CI: package content check, tests with the HAP-NodeJS of Homebridge 1.8.5 and 1.11.4, release workflow with npm
  trusted publishing (disabled until configured), Dependabot.
- README for publication (requirements, every option, network behaviour, limitations, troubleshooting) and
  `docs/publishing.md`.

### Changed

- **Accessory names in English by default** ("Vehicle plugged in", "Charging", "Charging allowed", "Charger",
  "House"); up to 0.4.0 they were French. Accessories created by earlier versions keep their French names; set
  `"language": "fr"` to name the new ones in French too.
- Settings form in English (titles and descriptions).
- Requires Homebridge 1.8.5 or later in the 1.x line (`engines.homebridge` `^1.8.5 || ^2.0.0`): Homebridge 1.8.0 to
  1.8.4 do not support Node.js 22, which the plugin requires.
- Package description, keywords and the settings form header no longer say "in development".

## 0.4.0 - 2026-11-23

### Changed

- **Breaking (Matter):** with `enableEnergy` and `enableControl`, "Borne" is now a Matter **outlet with watts**
  (charging power, energy, pause and resume); with `enableEnergy` alone it stays a sensor. The 0.3.0 outlet
  "Voiture" (without measurement) is removed: its automations must be recreated on "Borne".
- **Breaking (Matter):** the sensor "Maison" is only created with the new option `enableHousePower`.

### Added

- Option `enableHousePower` (per charger, off by default, needs `enableEnergy` and the V2C clamp meter). Turned off,
  the house energy total is kept and resumes when turned on again.
- Migration from 0.1, 0.2 and 0.3: the energy total of each replaced Matter accessory is read from Homebridge's
  cache and carried over (the counters never go back) before the accessory is removed.

## 0.3.0 - 2026-11-23

### Changed

- **Breaking (Matter):** the energy accessories become the sensors "Borne" (charging power and energy) and "Maison"
  (house consumption without the car); pause and resume over Matter move to an outlet "Voiture" without
  measurement. New accessory identities (to place again in the Home app); energy totals carried over.

## 0.2.0 - 2026-11-23

### Added

- Matter accessory "Maison": house consumption without the car, computed from the charger's `HousePower` and
  `ChargePower`, with a 20 s smoothing around pauses, resumes and large power changes.

## 0.1.1 - 2026-11-23

### Fixed

- The Matter accessory requires Homebridge 2.5.0 or later (one info line otherwise).
- The Matter accessory shows "No Response" when the charger is lost, without stack traces in the log.
- A charging session runs from plug-in to unplug.
- The log says whether a command came from HomeKit or Matter.

## 0.1.0 - 2026-11-23

### Added

- Option `enableEnergy` (per charger, off by default): Matter outlet "Voiture" with charging power, cumulative
  energy (saved in the Homebridge storage directory, never going back), pause and resume.
- Debug trace of HomeKit commands with their timing.

### Fixed

- A reading started before a restart is ignored.
- An unconfirmed command applied late is labelled as such in the log.

## 0.0.3 - 2026-11-23

### Fixed

- Services have a `ConfiguredName`: a name chosen in the Home app is kept across restarts.
- Duplicate HomeKit commands received while a command is in progress are accepted without a second write.
- Resume requests are logged like pauses.

## 0.0.2 - 2026-11-22

### Added

- Option `enableControl` (per charger, off by default): HomeKit outlet "Recharge autorisée" to pause and resume the
  charge. The only write of the plugin (`Paused` 0 or 1), confirmed by reading the charger back, refused when offline,
  busy or within 5 s of the previous command, never retried.
- Pause and resume transitions are logged with their origin.

### Fixed

- "Recharge en cours" requires power actually delivered and no pause, not only the charger's state C.

## 0.0.1 - 2026-11-22

### Added

- Read-only HomeKit accessory per charger, read over the charger's local HTTP API (`GET /RealTimeData`, no cloud,
  no API key): occupancy sensors "Véhicule branché" (vehicle plugged in) and "Recharge en cours" (charging).
- Configuration of chargers by local address (`chargers[].name`, `chargers[].host`) and `pollIntervalSeconds`
  (5 to 300 s, default 10); polling without overlapping requests, backoff while the charger does not answer,
  "No Response" after 3 missed intervals.
- Stable accessory identity derived from the charger's identifier, which is never logged (hashed serial number).

## 0.0.0 - 2026-11-22

### Added

- Project skeleton: dynamic platform `V2CTrydan`, inactive until a charger is configured; TypeScript, ESLint,
  `node:test`, CI on Node 22, 24 and 26.
