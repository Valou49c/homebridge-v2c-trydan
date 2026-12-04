# ADR 0003: Charging power and energy over Matter ("Charger", "House")

- Status: **Accepted** (0.1.0; revised in 0.2.0, 0.3.0 and 0.4.0). The current layout is the one of 0.4.0, described
  in "Decision"; "History" explains how it was reached.
- Date: 2026-11-23

## Context

Users want to see in the Home app, in real time, the charging power of the car, the house consumption without the
car, and the cumulative charging energy for the Energy view.

- HAP has no standard power characteristic that the Home app displays. Homebridge 2.2+ exposes the Matter clusters
  `ElectricalPowerMeasurement` and `ElectricalEnergyMeasurement` to plugins (`api.matter`). The Home app shows watts
  on outlet tiles from iOS 27 and lists bridged devices individually in the Energy view from iOS 27.3 (third-party
  sources: homebridge-shelly-matter, homebridge-z2m; no Apple documentation).
- `RealTimeData` gives `ChargePower` (W), `ChargeEnergy` (kWh, "energy of the current session", reset behaviour
  unknown), `HousePower` (W, total grid power with the V2C clamp meter, **charge included**) and the L1 voltage and
  current.
- `ChargePower` keeps the pre-pause value for up to about 15 s after a pause, and a resumed charge shows 0 W for a
  few seconds ([observations](../v2c-api-observations.md)).
- Many Trydan owners have no V2C clamp meter: without it `HousePower` is zero or meaningless.

## Decision

1. **Matter, only where it is enabled.** Per-charger option `enableEnergy` (false by default). The plugin uses
   `api.matter` only when `api.isMatterEnabled()` is true and Homebridge is 2.5.0 or later (the Matter API it was
   built and tested against); otherwise it logs one info line (only if `enableEnergy` is set) and runs no Matter
   code. No new dependency.
2. **"Charger" with `enableControl`**: one Matter `OnOffOutlet` **with measurement** (power: 0 W while paused, otherwise
   the raw `ChargePower`, L1 voltage and current; cumulative charging energy) **and** pause/resume through the same
   `CommandController` as the HomeKit outlet (same allowlist, read-back, 5 s rule, duplicates; [ADR 0002](0002-write-policy.md)).
   `BUSY` and `RATE_LIMITED` answer `Busy`, other refusals `Failure`, and the OnOff state stays as it was. It is the
   only measuring accessory of the charge, so it is counted once in the "Power" summary.
3. **"Charger" without `enableControl`**: an `ElectricalSensor` with the same measurement and no command, so that no
   outlet exists without an action.
4. **"House"**: an `ElectricalSensor`, house without the car, created only with the per-charger option
   `enableHousePower` (and `enableEnergy`). Formula `max(0, HousePower − ChargePower)`, isolated in one pure function
   (`src/energy/housePower.ts`, `HOUSE_POWER_STRATEGY = 'subtract'`, an internal constant), confirmed during a charge
   against the V2C app, which computes the house the same way. After a change of `paused`, of `ChargeState`, or a
   `ChargePower` step of more than 1000 W, the last stable value is kept for 20 s (the two powers are not refreshed
   together).
5. **Sensors have no OnOff cluster, no handler and no access to the controller** (tested). No URL is built and no
   request is sent from `src/matter/` or `src/energy/` (tested).
6. **Power**: values above 25 kW or negative are not used; `null` ("no measurement") when the reading is stale.
   **Reachability**: `bridgedDeviceBasicInformation.reachable` is set to `false` when the last reading is stale (3
   polling intervals; max(3 intervals, 90 s) and no backoff since ADR 0005) and back to `true` at the next reading, with
   a timer so that it happens exactly when the reading becomes stale.
7. **Energy source: integration of the displayed power**, not `ChargeEnergy`, whose resolution and reset behaviour are
   unknown. Each reading's power is held until the next one; nothing is integrated across a gap of more than 3
   polling intervals. A session runs from plug-in to unplug, pauses included; at its end the integrated energy is
   logged at debug level next to the last `ChargeEnergy` seen.
8. **Persistence**: `<Homebridge storage>/homebridge-v2c-trydan/energy.json` (`api.user.storagePath()`), keyed by
   the hashed serial (never the charger ID), atomic write (temporary file, fsync, rename), at most every 15 min, plus
   at the end of a charging session and at shutdown. On start the total is the larger of the file and Homebridge's
   cached Matter state: **the counter never goes back**. With `enableHousePower` off, `houseWh` is kept (not fed, not
   erased). The energy attribute is pushed at most every 60 s.
9. **The HomeKit outlet "Charging allowed" is kept**; a command from either side updates both.
10. **Names by language** (option `language`, English by default, French, Spanish; `src/i18n.ts`): only for the
    accessories created. A cached Matter accessory is registered again under its cached name (Homebridge would
    otherwise take the new one), so a change of language renames nothing in the Home app; UUIDs never depend on a
    name. Versions up to 0.4.0 used the French names "Borne" and "Maison".

11. **Clamp meter error** (0.6.0): while `SlaveError` is not `0` the value of `HousePower` is unknown (never
    observed), so "House" publishes no power (`null`) and is unreachable ("No Response"), and the house energy is not
    integrated; back to `0`, it resumes with a new reference. An error at the first reading registers "House" without
    a value and makes it unreachable before any value is published. `null` means unknown in Matter (documented);
    "No Response" for an unreachable accessory is observed; how the Home app shows `null` while reachable was never
    observed (hypothesis: misleading), hence both. "Charger" is not affected; without `SlaveError` (older firmware),
    nothing changes.

## Alternatives considered

- **Deltas of `ChargeEnergy`**: rejected for now (unknown reset and resolution); kept as a comparison in the logs.
- **`EnergyEvse` device type**: no source on how the Home app displays it.
- **A measuring outlet next to a measuring sensor for the charge**: rejected; the "Power" summary adds up everything
  that measures in a room, so the charge would be counted twice.
- **The house as an always-on outlet** (0.2.0): its tile shows watts, but an outlet that refuses `off` looks broken and
  Siri's "turn off all the outlets" fails on it.

## History

- **0.1.0**: one Matter outlet "Voiture" with power, energy and pause/resume.
- **0.1.1**: reachability and "no measurement" when the reading is stale; refusals handed to Homebridge with a
  one-line stack (Homebridge logs every Matter handler error at error level); logs say whether a command came from
  HomeKit or Matter. Observed: after a refused command, the Home app re-sends it in two short bursts then gives up
  (with HAP it re-sends a refused write until it is applied).
- **0.2.0**: "Maison" as an always-on outlet, with the formula still unconfirmed and the smoothing.
- **0.3.0**: two sensors "Borne" and "Maison" and an outlet "Voiture" without measurement, to avoid counting the charge
  twice. Observed with iOS 27.2.1: a sensor is a tile marked as not supported ("Non géré", watts in its details),
  can be hidden from the home view, and counts in the "Power" summary of its room and home.
- **0.4.0**: two "not supported" tiles and an outlet without watts looked broken for a published plugin, and the house
  needs the clamp meter: "Borne" becomes a measuring outlet with `enableControl`, "Maison" needs `enableHousePower`,
  "Voiture" is removed.

## Migration: new UUIDs

Homebridge 2.5.0 can keep a cached accessory under the same UUID when its structure changes: it unregisters it and
creates a new endpoint with the same `id` and `uniqueId` (`dist/matter/server/AccessoryManager.js`,
`registerAccessory`). How the Home app handles a device that keeps its identity but changes device types is not
documented. Rule: **an accessory that changes device type gets a new UUID; an identical accessory keeps its UUID**
(and its room, favorite and settings in the Home app). UUIDs derive from the charger ID and a suffix.

The accessories to remove are listed in `src/matter/legacy.ts` and `#bindEnergy` (`src/platform.ts`). Their cached
`cumulativeEnergyImported` is read first (`getAccessoryState`); the new total is the larger of it and `energy.json`,
written at once; the removal waits for these reads (tested, including a slow read):

| Cached accessory | Removed when | Its energy goes to |
| --- | --- | --- |
| `:energy-charge` "Voiture" (0.1/0.2) | always | `chargeWh` |
| `:energy-house` "Maison" outlet (0.2) | always | `houseWh` (kept even without `enableHousePower`) |
| `:control-car` "Voiture" (0.3.0) | always | nothing to carry |
| `:energy-charger-sensor` charger sensor | `enableControl` on | `chargeWh` (charger outlet) |
| `:energy-charger-outlet` charger outlet | `enableControl` off | `chargeWh` (charger sensor) |
| `:energy-house-sensor` house sensor | `enableHousePower` off | `houseWh` (kept) |

In the Home app a removed accessory disappears with its room, favorite and automations; the new ones are placed again
by hand (README, "Migration from 0.1, 0.2 or 0.3"). The Energy view history of a removed accessory is not carried
over (hypothesis: it is Apple's data).

## Consequences

- Nothing changes on a bridge without Matter.
- Enabling it needs "Enable Matter" on the bridge or child bridge and a Matter pairing.
- Home app limitations with iOS 27.2.1 (sensors shown as not supported, "Charger" missing from the home's "Power" details, energy
  not shown in the accessory details) are documented in the README; the plugin does not work around them.
