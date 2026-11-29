# homebridge-v2c-trydan

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Homebridge plugin for the **V2C Trydan** EV charger. It reads the charger over the **local network** (no cloud, no
account, no API key) and shows in the Apple Home app:

- whether a vehicle is plugged in and whether it is actually charging (HomeKit);
- optionally, a switch to **pause and resume** the charge (the only change the plugin can ever make);
- optionally, with **Matter**, the **charging power and energy** (watts on the tile, the Home app's "Power" summary)
  and the house consumption without the car.

> **Status: 0.6.0, verified by Homebridge.** Tested with one single-phase Trydan only (firmware 2.5.1 and
> 2.5.2, V2C clamp meter, no solar installation), Homebridge 2.5 and iOS 27.2.1. Accessory names in English, French or
> Spanish (option [`language`](#language)). Feedback from other installations is welcome (issues).

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [HomeKit accessory](#homekit-accessory)
- [Matter accessories "Charger" and "House"](#matter-accessories-charger-and-house)
- [What the plugin does on your network](#what-the-plugin-does-on-your-network)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [Migration from 0.1, 0.2, 0.3 or 0.4](#migration-from-01-02-03-or-04)
- [Avoiding accidental taps](#avoiding-accidental-taps)
- [Development](#development)

## Requirements

- A V2C Trydan whose local HTTP API answers `GET http://<charger-ip>/RealTimeData` (firmware 2.1.16 or later
  according to V2C; tested with 2.5.1 and 2.5.2), on the same local network as Homebridge.
- **A fixed address for the charger**: reserve it in your router's DHCP settings (see [Installation](#installation)).
- Node.js 22.12 or later, 24 or 26.
- Homebridge 1.8.5 or later, or 2.x. The HomeKit accessory works with both; the tests run with the HAP-NodeJS of
  Homebridge 1.8.5, 1.11.4 and 2.5.
- For the Matter accessories only: **Homebridge 2.5.0 or later with Matter enabled** on the bridge or child bridge
  that runs the plugin, and a Matter-capable home hub for the Home app.
- For the "House" sensor only: the **V2C clamp meter** (current clamp on the grid supply, configured in the V2C app).

## Installation

1. **Reserve the charger's address in your router** (DHCP reservation). The plugin reads the charger at the
   configured address only: after a power cut, a charger without a reserved address may get another one, and the
   plugin does not find it again by itself (it never scans the network, by design). It then logs, after 30 min
   without an answer: `no answer for 30 min at the configured address; check that the charger is powered and that
   its address has not changed`.
2. In the Homebridge UI, open **Plugins**, search for **V2C Trydan** (`homebridge-v2c-trydan`) and install it.
3. Configure it (form below). Running it as a **child bridge** is recommended; for the Matter accessories, enable
   **Matter** on that child bridge, then pair its Matter bridge in the Home app (its own Matter QR code, separate
   from the HomeKit one).
4. Restart Homebridge (or the child bridge).

The plugin installs nothing else and runs no install script. Until at least one charger is configured, it stays
inactive and logs a single warning.

## Configuration

Through the plugin's settings form in the Homebridge UI, or in `config.json`:

```json
{
  "platform": "V2CTrydan",
  "name": "V2C Trydan",
  "language": "en",
  "chargers": [
    {
      "name": "Garage charger",
      "host": "<charger-ip>",
      "enableControl": false,
      "enableEnergy": false,
      "enableHousePower": false,
      "showSchedule": false
    }
  ],
  "pollIntervalSeconds": 10
}
```

| Option | Scope | Default | Description |
| --- | --- | --- | --- |
| `name` | platform | `V2C Trydan` | Log prefix of the plugin. |
| `language` | platform | `en` | Names of the accessories and services created: `en`, `fr` or `es` (see [Language](#language)). |
| `chargers` | platform | none | One entry per charger. Without a valid entry the plugin stays inactive; empty or absent, it also removes its accessories. |
| `name` | charger | required | Name of the charger in the logs and of its HomeKit accessory. |
| `host` | charger | required | Local IPv4 address or host name of the charger, without `http://` or port. |
| `enableControl` | charger | `false` | Allows pausing and resuming the charge from the Home app. Off: strictly read-only. |
| `enableEnergy` | charger | `false` | Adds the Matter accessory "Charger" (power and energy). Needs Matter on the bridge. |
| `enableHousePower` | charger | `false` | Adds the Matter sensor "House". Needs `enableEnergy` and the V2C clamp meter. |
| `showSchedule` | charger | `false` | Adds the read-only HomeKit sensor "Charging scheduled": the charger's schedule is enabled. |
| `pollIntervalSeconds` | platform | `10` | Reading interval, 5 to 300 s. |

Details:

- **`enableControl`**: adds the outlet "Charging allowed" (and makes the Matter "Charger" an outlet). Each command
  sends **one** write and is confirmed by reading the charger back. It is refused when the charger is offline or
  disabled, when a command is still being applied, or within 5 s of the previous one, and the plugin never retries it. A refused
  command may be sent again by the Home app and applied once the 5 s window has passed: the 5 s rule limits the write
  rate, it does not cancel a command. Turned off, the outlet is removed.
- **`enableEnergy`**: without Matter enabled on the bridge running the plugin, it has no effect and the plugin logs
  one info line.
- **`enableHousePower`**: without the clamp meter, the charger's house value is zero
  or meaningless. Without `enableEnergy`, it has no effect (one info line).
- **`showSchedule`**: detected while the schedule set in the V2C app is enabled on the charger (`Timer`). It says that
  a schedule is on, not that a charge is about to start. Read-only: the plugin never changes the schedule. Turned off,
  the sensor is removed.
- A charger configured twice (same charger, two entries) is used once; the second entry is ignored with a warning.
- Invalid values are ignored or corrected with a warning (for example `pollIntervalSeconds` outside 5 to 300, or an
  unknown `language`, which gives `en`).

### Language

`language` sets the names of the accessories and services **the plugin creates**; the logs stay in English.

| Role | `en` (default) | `fr` | `es` |
| --- | --- | --- | --- |
| HomeKit occupancy sensor: vehicle plugged in | Vehicle plugged in | Véhicule branché | Vehículo conectado |
| HomeKit occupancy sensor: charging | Charging | Recharge en cours | Cargando |
| HomeKit outlet (`enableControl`) | Charging allowed | Recharge autorisée | Carga permitida |
| HomeKit occupancy sensor: schedule enabled (`showSchedule`) | Charging scheduled | Recharge programmée | Carga programada |
| Matter accessory of the charge (`enableEnergy`) | Charger | Borne | Cargador |
| Matter sensor of the house (`enableHousePower`) | House | Maison | Casa |

- **Existing accessories and services keep their names**: changing `language` renames nothing in the Home app. Only
  what is created afterwards (a new charger, the outlet when `enableControl` is turned on, a Matter accessory) takes
  the names of the new language. The HomeKit accessory itself is named after the charger's `name`.
- To rename an existing accessory or service, rename it in the Home app (that name is kept across restarts).
- This README uses the English names.

## HomeKit accessory

One accessory per charger, named after the charger:

- **"Vehicle plugged in"** (occupancy sensor): detected while a vehicle is connected.
- **"Charging"** (occupancy sensor): detected only while power is actually delivered (state C,
  not paused, at least 100 W). The charger stays in state C ("the vehicle requests energy") while paused at 0 W, and
  a resumed charge shows 0 W for a few seconds before the power comes back.
- **"Charging allowed"** (outlet, only with `enableControl`): **on** = charging allowed, **off** = charge paused. Its
  **"in use"** indicator follows "Charging". A refused or unconfirmed command
  shows "No Response" or returns to the real state.
- **"Charging scheduled"** (occupancy sensor, only with `showSchedule`): detected while the charger's schedule is
  enabled. Usable as an automation trigger ("when Charging scheduled stops detecting...").

**Alerts**: "Vehicle plugged in" and "Charging" report a **fault** (`StatusFault`; how the Home app shows it was not observed) while
the charger reports a fault (state F, code 4: system fail or leak; state E, code 5: ground fail; state D, code 6:
ventilation required, the vehicle still counting as plugged in) or while it is **disabled** (`Locked`, set in the V2C
app). While it is disabled, pause and resume are refused. Each case logs one warning when it appears and one line when
it ends, never a line per reading.

The services expose a `ConfiguredName`: a name you choose in the Home app is kept across restarts. It does
**not** rename a service the Home app already shows under another name (for example an outlet first added by 0.0.1
and still displayed under the accessory's name): rename it once by hand; that name is then kept.

When the charger cannot be read for 3 polling intervals, the accessory shows "No Response".

## Matter accessories "Charger" and "House"

With `enableEnergy` and Matter enabled, the plugin adds **separate Matter accessories**, paired with the Matter code
of the bridge (not the HomeKit code) and fed by the same reading (no extra request):

| Options | "Charger" | "House" |
| --- | --- | --- |
| `enableEnergy` + `enableControl` | **outlet with watts**: on = charging allowed, off = paused; charging power and energy | with `enableHousePower` |
| `enableEnergy` alone | **sensor**: charging power and energy, no command | with `enableHousePower` |

- **"Charger"**: charging power (**0 W while paused**, otherwise the charger's `ChargePower`) and cumulative charging
  energy. As an outlet, turning it off or on pauses or resumes the charge through the same checks as "Charging
  allowed" (the two outlets follow each other). A command refused by the plugin (for example within 5 s of the
  previous one) stays refused: with Matter the Home app retries briefly then gives up, whereas with the HomeKit
  outlet it re-sends it until it is applied.
- **"House"** (`enableHousePower`, V2C clamp meter): the house consumption without the car, `HousePower −
  ChargePower`, never below 0. With the clamp, `HousePower` is the total grid power, car included (checked during a
  charge: the plugin and the V2C app show the same grid, car and house values). Around a pause, a resume or a large
  change of the charging power, the last stable value is kept for 20 s (the charger does not refresh both powers at
  the same moment).
- **Energy**: integrated by the plugin from the power and saved in the Homebridge storage directory
  (`homebridge-v2c-trydan/energy.json`, `chargeWh` and `houseWh`); it never goes back. With `enableHousePower` off,
  `houseWh` is kept as it was (turned on again, "House" resumes from it).
- **Charger offline**: the accessories show "No Response" and the powers "no measurement", 30 s after the last
  reading.
- **Clamp meter error** (`SlaveError` other than `0`, for example `07` slave not found or `10` clamp not connected):
  "House" shows "No Response" and counts no energy until the clamp is back (its value cannot be trusted meanwhile);
  "Charger" is not affected. The log shows one warning (for `04` waiting Wi-Fi and `05` waiting communication, only
  after 60 s, as when the charger starts) and one line when it is back; without `enableHousePower`, at debug level only.
- Changing `enableControl` replaces "Charger" (outlet or sensor: a new accessory to place again, energy kept); turning
  `enableHousePower` off removes "House" (turned on again, it is a new accessory, energy kept).

**Where to see them in the Home app** (iOS 27.2.1):

- The outlet "Charger" is a normal outlet tile with its watts.
- A sensor ("Charger" without `enableControl`, "House") is a **tile marked as not supported** ("Non géré" in French);
  open it to see the watts. You can **hide** it from the home view (accessory settings); it stays visible in its room.
- **"House" is not offered by the pairing assistant** (the Home app does not handle its device type), but it is
  added with the bridge: it appears in the home and is listed with its watts in the details of the home's **"Power"
  summary** ("Alimentation" in French).
- Each accessory counts once in the "Power" summary of its room and of the home: put "Charger" and "House" in the
  same room to see the total consumption (car + house). The details of that summary may open **empty** while the
  summary shows the right value (Home app limitation, hypothesis).
- **"Charger" is missing from the details of the home's "Power" summary** (observed with iOS 27.2.1 during a charge
  of about 7 kW): the "Charger" tile shows its watts, its room shows its "Power" summary with "Charger", and the home's
  total is "House" + "Charger", but the home's **details** do not list "Charger", whereas they list "House" and a Matter
  device paired directly (a light bulb). Hypothesis, from third-party reports: with iOS 27.2, bridged accessories other
  than electrical sensors are not listed one by one in those details, a limitation reported as fixed in iOS 27.3
  ([source](https://keremerkan.dev/posts/homebridge-shelly-matter/)). The plugin does not work around it: exposing
  "Charger" a second time as a sensor would count the charge twice in the totals.
- The energy is not shown in the accessory details with iOS 27.2.1; it is expected in the Energy view with iOS 27.3,
  which lists bridged accessories individually (hypothesis, from other plugins' reports).

## What the plugin does on your network

- **Reading**: one `GET http://<host>/RealTimeData` per charger every `pollIntervalSeconds`, never two at once,
  with a timeout, and a slower pace (up to 5 min) while the charger does not answer. The Home app is answered from the
  last reading, never by a new request.
- **Writing**: only with `enableControl`, and only when you pause or resume from the Home app (or Siri, or an
  automation): one `GET http://<host>/write/Paused=1` (pause) or `/write/Paused=0` (resume), then reads to confirm it.
  The code allows no other setting and no other value; polling never writes.
- **Never**: `/read/` requests, any other `/write/` keyword (current, schedule, dynamic power…), the V2C cloud,
  analytics or tracking. The plugin sends nothing outside your local network.
- **Data kept**: the energy totals in `<Homebridge storage>/homebridge-v2c-trydan/energy.json` and Homebridge's own
  accessory cache. The charger's identifier is only stored as a hash; it never appears in the logs, nor the charger's
  Wi-Fi name. The charger address is logged at debug level only.

## Known limitations

- **Names**: English, French or Spanish only ([Language](#language)); the settings form and the logs are in English.
- **House under-estimated during a charge**: the charger or its clamp seems to under-estimate the house by about
  300 W during a charge or when it starts (observed once: house at 0 W in the plugin **and** in the V2C app, a few
  hundred watts shortly before). "House" can then show 0 W or too little; the plugin cannot correct it.
- **Matter in the Home app** (iOS 27.2.1): sensors shown as not supported, "Charger" not listed in the home's "Power"
  details (expected to be fixed by iOS 27.3), "Power" details possibly empty, watts possibly missing on the "Charger"
  tile after an update (see [Troubleshooting](#troubleshooting)).
- **Siri**: "turn off all the outlets" **pauses the charge** through "Charger" and "Charging allowed". Keep them out
  of such requests (rooms), or avoid the phrase.
- **Schedule**: the charger's schedule is managed by the V2C app and the physical button; the plugin never writes
  `Timer`. A manual start (V2C app or button) disables the schedule. A pause or resume sent by the plugin left the
  schedule on with the vehicle disconnected; its effect with a vehicle connected has not been observed yet. A stop
  with the button keeps the charge paused, even after unplugging, until it is resumed.
- **Energy history**: the energy history of a removed Matter accessory is not carried over to its replacement in the
  Home app (hypothesis: it is Apple's data); the plugin's counters are.
- **Not tested with a solar (photovoltaic) installation** nor with a home battery: with solar production, "House" may
  be wrong (hypothesis: the sign and meaning of `HousePower` and `GridPower` when power is exported are unknown).
  `FVPower` (solar) and `BatteryPower` are not exposed. If you have such an installation, please open an issue with
  a `RealTimeData` reading taken while the sun produces, after removing `ID`, `SSID` and `IP`, and what the V2C app
  shows at the same moment.
- Tested with one single-phase charger; three-phase chargers and several chargers on one plugin are supported by the
  code but not tested on real hardware.

## Troubleshooting

**The plugin does nothing.** Check that at least one charger has a `name` and a valid `host` (no `http://`, no
port); otherwise the log says `No valid charger configured`. Check that the charger answers
`http://<charger-ip>/RealTimeData` from the Homebridge machine.

**To remove the plugin's accessories** (for example the tiles of a charger you no longer use): remove the charger
from `chargers`. When the list is **empty** (or absent), the plugin removes all its HomeKit and Matter accessories at
the next start and logs `No charger configured: N cached accessories removed`; the energy totals in `energy.json` are
kept. When the list still holds entries that are **all invalid** (a typing error), nothing is removed and the log says
`Cached accessories are kept; to remove them, empty the chargers list`.

**"No Response" in the Home app.** The charger has not been read for 3 polling intervals: it is off, its address
changed (reserve it in the router), or the network is down. The log shows `charger unreachable, now offline` and
`charger back online`, and after 30 min without an answer one `no answer for 30 min at the configured address` line
per outage. The Home app may keep showing the last state until it is relaunched.

**A pause or resume is refused.** The log says why: charger offline, no recent reading, charger disabled (enable it
in the V2C app), a previous command still being applied, or less than 5 s since the previous command. The plugin never retries on its own.

**No Matter accessory.** Check that Matter is enabled on the bridge or child bridge running the plugin (Homebridge
2.5.0 or later) and that `enableEnergy` is on; the log says so in one info line otherwise. Then pair that Matter
bridge in the Home app.

**The "Charger" tile shows no watts after an update** (observed after adding the outlet "Charger" to an already paired
Matter bridge, in development and in production, iOS 27.2.1). The outlet does measure: its power is counted in the
"Power" summary. Remedy observed:

1. In the Home app, **remove the Matter bridge** of the child bridge, then pair it again with its Matter QR code
   from the Homebridge UI. Tell the Matter bridge from the HomeKit bridge **by their content** (the Matter bridge
   holds "Charger" and "House", the HomeKit bridge holds the charger accessory with "Vehicle plugged in"), not by
   their name, which can be the same. Removing it also removes the rooms, favorites and automations of "Charger" and
   "House": note them first.
2. If pairing fails and the log shows `commissioned: true`: stop the child bridge, **move** (do not delete) its
   folder `matter/<id>` out of the Homebridge storage directory (keep it until pairing works), then start the child
   bridge again: it shows a new QR code and `commissioned: false`.

**The Matter bridge does not start after a power cut (`Storage is locked by another process`).** Observed once
after a power cut of several days: the child bridge failed to start over and over, before the plugin was even loaded,
with `[Matter/Server] Failed to start Matter server` and `Caused by: [storage-lock] Storage is locked by another
process (pid ...)`, then started again by itself a few hours later. Hypothesis: a lock of the Matter storage left by
the process killed by the power cut, whose process number was given to another process after the restart. Homebridge
then shows its generic message about a plugin "not catching its errors", but **it is not the plugin**. What to do:

- restart Homebridge (the whole service, not only the child bridge); wait, it may clear by itself;
- **do not delete** the Matter storage (it holds the pairing with your home: deleting it means pairing again and
  placing the accessories again);
- if it persists, report it to Homebridge, with the log lines around the failure; **remove the line containing
  `Passcode=`** (it holds the pairing code) and any QR code before sharing.

**Never share** the QR code or the pairing code (HomeKit or Matter) in a screenshot, an issue or a log excerpt.

**Reporting a problem**: open an issue with the plugin, Homebridge, Node.js and iOS versions and the relevant log
lines (`[V2C Trydan]`), after removing any address, QR code or pairing code.

## Migration from 0.1, 0.2, 0.3 or 0.4

Versions up to 0.4.0 named everything in French. Their accessories **keep their names** after an update (see
[Language](#language)); add `"language": "fr"` to the platform **in the same configuration change as the update** so
that the accessories created by the update or later are named in French too.

**From 0.4.0**: nothing changes in the Home app.

From earlier versions, at the first start the plugin reads the energy total of the Matter accessories it replaces,
then removes them; the energy counters never go back. Log, for example: `the Matter accessory "Borne" is removed
(replaced by the outlet "Charger", enableControl is on); its energy total (... kWh) carries over to "Charger"`, then
`Matter accessory "Voiture" removed: replaced by the measuring charger outlet in 0.4.0 ...` (with `"language": "fr"`,
the new outlet is "Borne").

**From 0.3.0 with `enableEnergy` and `enableControl`** (sensors "Borne" and "Maison", outlet "Voiture"):

1. **To keep "Maison"**, add `"enableHousePower": true` to the charger **in the same configuration change as the
   update** (before the first start): otherwise the update removes "Maison" at its first start, and turning the option
   on later creates a new house sensor (to place and hide again; its energy is kept). Set this way, "Maison" keeps its
   identity and name: nothing to redo for it.
2. In the Home app, the sensor **"Borne"** and the outlet **"Voiture"** disappear, with their room, their place in
   the favorites and **the automations that used "Voiture"** (note them before updating). A new outlet (with watts),
   "Charger" or "Borne" depending on `language`, appears, possibly in the default room.
3. To do by hand: put the new outlet in its room (with "Maison" for the total), add it to the favorites if wanted,
   recreate the automations. If its tile shows no watts, see [Troubleshooting](#troubleshooting).

**From 0.3.0 with `enableEnergy` alone**: the sensor "Borne" is kept as is; "Maison" too with `enableHousePower`
(otherwise it is removed).

**From 0.1.x or 0.2.0** (outlet "Voiture" with watts, and the 0.2.0 outlet "Maison"): they are removed, their energy
is carried over, and the charger accessory (and the house sensor with `enableHousePower`) appear as new accessories,
named in the configured language; same steps 2 and 3.

The HomeKit accessory, "Recharge autorisée" and their automations are **not affected**. Going back to an earlier
version removes the new accessories and creates the old ones again (new pairing in the Home app); a 0.1.x plugin drops
`houseWh` at its next write of `energy.json`, `chargeWh` is kept.

See [CHANGELOG.md](CHANGELOG.md) for all changes.

## Avoiding accidental taps

A charge was once resumed by an accidental tap on "Charging allowed" while opening the accessory settings. To
reduce that risk (Home app settings, no plugin change):

- keep "Charging allowed" and the outlet "Charger" out of the **favorites**;
- on the charger accessory, use **"Show as Separate Tiles"**, so that the control is not part of the tile you open
  to look at the charger.

The exact effect depends on the Home app version (tile grouping is decided by Apple, not by the plugin). Siri and
automations are not affected.

## Development

```sh
npm ci
npm run check        # lint, build, tests
npm run check:pack   # content of the npm package
```

Design decisions are recorded in `docs/adr/`: local HTTP transport (0001), write policy (0002), energy over Matter
(0003). The charger's API as observed is in `docs/v2c-api-observations.md`; a fake charger for a development
Homebridge instance is described in `scripts/README.md`; publishing is described in `docs/publishing.md`.

## License

[Apache-2.0](LICENSE)

This is an independent community project. It is not affiliated with or endorsed by V2C. V2C and Trydan are trademarks of their owner.
