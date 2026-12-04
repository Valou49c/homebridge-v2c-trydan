# V2C Trydan local API: observations

What the plugin relies on, from the V2C documentation and from read and write tests on a real Trydan (firmware 2.5.1
and 2.5.2, single-phase). Anonymized responses are in `test/fixtures/v2c/local/`.

Every statement carries a certainty level:

- **Documented**: stated in the V2C sheet "Datamanager Modbus TCP & RTU", tab HTTP, linked from
  <https://v2charge.com/fr/support/integrations-api-mcp/>.
- **Observed**: seen on a real charger.
- **Hypothesis**: our interpretation, not confirmed.

This is not a copy of the V2C documentation: only what was observed and what the plugin uses.

## Transport

The plugin uses the charger's **local HTTP API** only ([ADR 0001](adr/0001-transport-local-http.md)). V2C also
offers a cloud API (`https://v2c.cloud/kong/v2c_service`, API key, 1,000 calls per day and per user, values as
strings, a `reported` shadow that is not refreshed in real time); it is not used.

| Request | Fact | Certainty | Plugin |
| --- | --- | --- | --- |
| `GET http://<charger-ip>/RealTimeData` | Returns a JSON object. Available from firmware 2.1.16. | Documented, observed | **Only read** (polling) |
| `GET http://<charger-ip>/write/<KeyWord>=<Value>` | **Writes** a setting, although it is a GET. | Documented, observed | Only `Paused=0` and `Paused=1`, from a Home app command (ADR 0002) |
| `GET http://<charger-ip>/read/` | Listed as "READ DATA" without any detail. | Documented (no detail) | **Never used** |
| Authentication, TLS, port | Nothing in the sheet; plain `http://` on port 80. Observed: no authentication. | Documented (absence), observed | Local network only |

## `RealTimeData`

All values are **numbers**, except `ID`, `FirmwareVersion`, `SSID` and `IP` (strings). Every response observed had
the same 35 fields.

### Fields

"W": the keyword is writable according to the sheet (the plugin only writes `Paused`).

| Field | Unit | Meaning | W | Certainty |
| --- | --- | --- | --- | --- |
| `ID` | | Charger identifier (the plugin only keeps a hash of it, never logged) | | Observed |
| `FirmwareVersion` | | Firmware version | | **Not documented**; observed |
| `ChargeState` | enum | `0` = A, waiting for vehicle; `1` = B, vehicle connected; `2` = C, "car charging" in the sheet, but **stays `2` while paused at 0 W** (the vehicle requests energy; not proof of delivery); `4` = F, system fail / leak; `5` = E, CP state E / ground fail; `6` = D, ventilation required. No code `3`. | | Documented; `0`, `1`, `2` observed |
| `ChargeMode` | enum | `0` = single-phase, `1` = three-phase, `2` = mixed | W | Documented; `0` observed |
| `ReadyState` | ? | `1` when a vehicle is connected and no current is delivered (connected, or paused in state C), `0` otherwise; not used by the plugin | | **Not documented**; hypothesis |
| `ChargePower` | W | Charging power; ≈ `VoltageMeasure_L1` × `IntensityMeasure_L1` on a single-phase charger (within 1 %) | | Documented; unit confirmed |
| `VoltageInstallation` | V | Installation voltage | W | Documented |
| `ChargeEnergy` | kWh | Energy of the current session (resolution 0.01 kWh) | | Documented |
| `SlaveError` | enum | Communication with the slave meter: `00` no error, `01` communication, `02` reading, `03` slave, `04` waiting Wi-Fi, `05` waiting communication, `06` wrong IP, `07` slave not found, `08` wrong slave, `09` no response, `10` clamp not connected | | Documented |
| `ChargeTime` | s | Duration of the current session | | Documented |
| `HousePower` | W | With the V2C clamp meter: total grid power, **charging power included** (= `GridPower`, also during a charge). House without the car = `HousePower − ChargePower`. | | Documented; inclusion observed |
| `FVPower` | W | Photovoltaic production | | Documented |
| `GridPower` | W | Grid power | | **Not documented**; observed |
| `BatteryPower` | W? | Home battery power | | **Not documented**; observed |
| `Paused` | | `1` = paused, `0` = not paused. **Not a charging indicator**: `0` while connected and not charging. | W | Documented; values observed |
| `Locked` | | Charger disabled: `0` = enabled, `1` = disabled | W | Documented |
| `Timer` | | Schedule: `1` = on, `0` = off. With `1` and a schedule out of range, a connected vehicle does not charge. | W | Documented; effect observed |
| `Intensity` | A | **Setpoint** offered to the vehicle: `0` when not offering, up to `MaxIntensity` while charging. Distinct from the measured current. | W | Documented; observed |
| `IntensityMeasure_L1`/`_L2`/`_L3` | A | Measured current per phase | | Documented; unit confirmed |
| `VoltageMeasure_L1`/`_L2`/`_L3` | V | Measured voltage per phase | | Documented; unit confirmed |
| `Dynamic` | | Dynamic modulation: `0` = off, `1` = on | W | Documented |
| `MinIntensity`, `MaxIntensity` | A | Current limits offered | W | Documented |
| `PauseDynamic` | | Dynamic control: `0` = modulating, `1` = not modulating | W | Documented |
| `LightLED` | % | LED brightness, 0–100 | W | Documented |
| `LogoLED` | bool | Logo LED: `0` = off, `1` = on | W | Documented |
| `DynamicPowerMode` | enum | `0` = Timed Power enabled; codes `1` to `5` differ between the tabs of the sheet | W | Documented (`0` only reliable) |
| `ContractedPower` | W | Contracted power | W | Documented |
| `SSID` | | Wi-Fi network (never logged by the plugin) | | Observed |
| `IP` | | Charger address | | Observed |
| `SignalStatus` | ? | Wi-Fi signal or connection status | | Observed, no enumeration |

### What the plugin concludes

- **`ChargeState` `2` alone does not mean "charging"**: it stays `2` while paused at 0 W. **`Paused` `0` alone does
  not either**: a connected vehicle with `Paused` `0` does not charge when a schedule (`Timer` `1`) is out of range.
  The plugin considers a charge active only in state C, not paused, and with at least 100 W.
- **Measurements lag behind a pause**: right after `Paused=1`, `ChargePower` and the measured current keep their
  previous value for up to about 15 s, then drop to 0. After `Paused=0`, the power stays at 0 W for a few seconds,
  then ramps up. The plugin shows 0 W as soon as the charge is paused.
- **`HousePower` and `ChargePower` are not refreshed at the same moment**: around a pause, `HousePower − ChargePower`
  can give a "house" of several kilowatts for a few seconds. The plugin keeps the last stable house value for 20 s
  after such a transition.
- **House under-estimated during a charge** (observed once, hypothesis): at the start of a charge, `HousePower` was
  equal to `ChargePower` (house 0 W) in the plugin and in the V2C app, while the house drew a few hundred watts just
  before; the charger or its clamp may under-estimate the house by about 300 W during a charge. Upstream of the
  plugin.
- **Solar and home battery: not observed.** The tested installation has no photovoltaic production and no battery
  (`FVPower` and `BatteryPower` at 0). With solar production, the sign of `GridPower` while exporting and whether
  `HousePower` is then the consumption or the grid flow are unknown: the house value of the plugin (`HousePower −
  ChargePower`) may be wrong (hypothesis). `FVPower` and `BatteryPower` are not exposed by the plugin.

### What the plugin shows from the other fields (0.6.0)

Never observed other than `SlaveError` `0`, `Locked` `0` and `ChargeState` `0`, `1`, `2`: the behaviour below is
tested with simulated readings only.

- `SlaveError` not `0` (clamp meter error): a warning in the log (for `04` waiting Wi-Fi and `05` waiting
  communication, only after 60 s), an info line when back to `0`, at debug level only without `enableHousePower`.
  "House" shows "No Response" and counts no energy meanwhile: the value of `HousePower` during an error is unknown.
- `Locked` `1` (charger disabled): a warning, a fault on the two HomeKit sensors, pause and resume refused (since
  0.7.0, with `enableLockControl`: an info line and no fault).
- `ChargeState` `4`, `5`, `6`: a warning and a fault on the two HomeKit sensors; with `6` the vehicle stays plugged in.
- `Timer`: the optional sensor "Charging scheduled" (`showSchedule`).

## Writes

Policy: [ADR 0002](adr/0002-write-policy.md) (`Paused` 0/1, read-back confirmation, no retry), extended by
[ADR 0004](adr/0004-lock-and-schedule-writes.md) (`Locked` and `Timer` 0/1, since 0.7.0).

| Question | `Paused=1` (pause) | `Paused=0` (resume) | Certainty |
| --- | --- | --- | --- |
| HTTP status, body | 200, `OK` (2 bytes) | same | Observed |
| Write duration | about 100 ms | same | Observed |
| New `Paused` visible in `RealTimeData` | at the first read-back | same | Observed |
| `ChargeState` | **stays `2` (C)** at 0 W | stays `2` | Observed |
| `Intensity` (setpoint) | set to `0` | set back at once to `MaxIntensity` | Observed |
| Measurements | follow with a delay (about 15 s) | 0 W for a few seconds, then the full power | Observed |
| `Timer` | unchanged | unchanged | Observed with the vehicle disconnected; **vehicle connected: unknown** |
| Persistence after a charger restart | unknown | unknown | Not tested |

The plugin still confirms every write by reading the charger back.

### Lock and schedule writes (`Locked`, `Timer`), 2026-11-29

Tested on a real charger, firmware 2.5.2.30, before the plugin exposed them; details in
[ADR 0004](adr/0004-lock-and-schedule-writes.md), section "Observations".

| Write | Effect | Certainty |
| --- | --- | --- |
| `Locked=1` / `Locked=0` | 200 `OK`, confirmed at the first read-back; LED red while locked | Observed |
| `Locked=1` while charging | the charge stops within 5 s, state 1, `Paused` 0, setpoint 0 | Observed |
| `Locked=0` after that, `Timer` 0 | the charge resumes by itself, full power at about 10 s | Observed |
| `Timer=0`, vehicle plugged in outside the range | **a charge starts** (about 30 s, then the full current) | Observed |
| `Timer=1` while charging outside the range | **the charge stops at once**, `Paused` 0 | Observed |
| `Timer` in the V2C app | not shown: its schedule and range stay as they were | Observed |
| Persistence of `Locked` and `Timer` after a charger restart | unknown | Not tested |

### Schedule (`Timer`) and manual actions

Since 0.7.0 the plugin writes `Timer` only through "Charge now" (`enableScheduleControl`). What is established:

| Action | Effect on `Paused` | Effect on `Timer` | Certainty |
| --- | --- | --- | --- |
| Start from the **V2C app** | charge starts | **goes to `0`** (schedule disabled) | Observed |
| Start with the **physical button** | charge starts | **goes to `0`** | Observed |
| Stop with the **physical button** | **goes to `1`** | **goes to `1`** (schedule re-enabled) | Observed |
| `Paused` written by the plugin, `Timer` `0` | follows the write | unchanged | Observed |
| `Paused` written by the plugin, `Timer` `1`, vehicle disconnected | follows the write | unchanged | Observed |
| Same, vehicle connected | unknown | unknown | Not tested |
| Unplugging after a stop with the button | **stays `1`** until an explicit resume | | Observed |
| Stop of a forced charge from the **V2C app** | **goes to `1`** | **goes to `1`** | Observed |

## Home app behaviour (iOS 27.2.1)

- One tap on an outlet may send **the same command several times within a second**; the plugin accepts the
  duplicates without a second write.
- **HomeKit (HAP)**: a refused command is **sent again** by the Home app several times per second, and the first one
  after the 5 s window is applied: a refusal delays a command, it does not cancel it.
- **Matter**: a refused command is re-sent in two short bursts, then dropped: a refused command stays refused.
- `ConfiguredName` does not rename a service the Home app already shows under another name.
- The energy of the Matter accessories is not shown in the accessory details.

## Firmware versions

| Firmware | Observations |
| --- | --- |
| 2.5.1 | Fixtures `local/realtime.disconnected.json`, `connected` and `charging`. |
| 2.5.2 | `RealTimeData` unchanged; fixtures `local/realtime.paused.json` and `resumed-ramping` (derived from the write test, not raw captures). |
| 2.5.2.30 | `Locked` and `Timer` write tests (2026-11-29); `RealTimeData` unchanged. |

The V2C sheet targets firmware 2.4.4 and states that `RealTimeData` is available from 2.1.16. The parser tolerates
firmware variations by design: only six documented fields are required, others are optional, unknown fields are
ignored.

## Open questions

1. `ReadyState` and `SignalStatus` (not documented).
2. Which `DynamicPowerMode` codes `1`–`5` are right (contradictory tabs)?
3. `ChargeEnergy` and `ChargeTime` after the end of a charge: reset at unplug, or kept until the next session?
4. Effect of a `Paused` write on the schedule with a vehicle connected.
5. Persistence of `Paused` and `Timer` after a charger restart.
6. The house under-estimate during a charge: charger, clamp, or measurement timing?
7. With solar production (and a home battery): sign of `GridPower` when exporting, meaning of `HousePower`, and the
   right house formula. A `RealTimeData` reading taken while the sun produces (with `ID`, `SSID` and `IP` removed)
   and the values of the V2C app at the same moment would answer it.
8. `SlaveError` on a charger without the V2C clamp meter: `0`, or a permanent code? And `HousePower` during a clamp
   error.
9. `Locked` `1` during a charge: does the charge stop, and what do `ChargeState` and `Paused` show?
