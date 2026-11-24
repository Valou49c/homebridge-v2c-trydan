# homebridge-v2c-trydan

Homebridge plugin for the **V2C Trydan** EV charger. It reads the charger over the **local network** (no cloud, no
account, no API key) and shows in the Apple Home app:

- whether a vehicle is plugged in and whether it is actually charging (HomeKit);
- optionally, a switch to **pause and resume** the charge (the only change the plugin can ever make);
- optionally, with **Matter**, the **charging power and energy** (watts on the tile, the Home app's "Power" summary)
  and the house consumption without the car.

> **Status: 0.4.0, not published on npm yet.** Tested with one Trydan (firmware 2.5.1 and 2.5.2, single-phase,
> V2C clamp meter), Homebridge 2.5 and iOS 27.2.1. The accessory and service names are in French (see
> [Known limitations](#known-limitations)).

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [HomeKit accessory](#homekit-accessory)
- [Matter accessories "Borne" and "Maison"](#matter-accessories-borne-and-maison)
- [What the plugin does on your network](#what-the-plugin-does-on-your-network)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [Migration from 0.1, 0.2 or 0.3](#migration-from-01-02-or-03)
- [Avoiding accidental taps](#avoiding-accidental-taps)
- [Development](#development)

## Requirements

- A V2C Trydan whose local HTTP API answers `GET http://<charger-ip>/RealTimeData` (firmware 2.1.16 or later
  according to V2C; tested with 2.5.1 and 2.5.2), on the same local network as Homebridge.
- A fixed address for the charger: reserve it in your router's DHCP settings.
- Node.js 22.12 or later, 24 or 26.
- Homebridge 1.8.5 or later, or 2.x. The HomeKit accessory works with both; the tests run with the HAP-NodeJS of
  Homebridge 1.8.5, 1.11.4 and 2.5.
- For the Matter accessories only: **Homebridge 2.5.0 or later with Matter enabled** on the bridge or child bridge
  that runs the plugin, and a Matter-capable home hub for the Home app.
- For "Maison" only: the **V2C clamp meter** (current clamp on the grid supply, configured in the V2C app).

## Installation

1. In the Homebridge UI, open **Plugins**, search for **V2C Trydan** (`homebridge-v2c-trydan`) and install it.
2. Configure it (form below). Running it as a **child bridge** is recommended; for the Matter accessories, enable
   **Matter** on that child bridge, then pair its Matter bridge in the Home app (its own Matter QR code, separate
   from the HomeKit one).
3. Restart Homebridge (or the child bridge).

The plugin installs nothing else and runs no install script. Until at least one charger is configured, it stays
inactive and logs a single warning.

## Configuration

Through the plugin's settings form in the Homebridge UI (its option titles are in French), or in `config.json`:

```json
{
  "platform": "V2CTrydan",
  "name": "V2C Trydan",
  "chargers": [
    {
      "name": "Garage charger",
      "host": "<charger-ip>",
      "enableControl": false,
      "enableEnergy": false,
      "enableHousePower": false
    }
  ],
  "pollIntervalSeconds": 10
}
```

| Option | Scope | Default | Description |
| --- | --- | --- | --- |
| `name` | platform | `V2C Trydan` | Log prefix of the plugin. |
| `chargers` | platform | none | One entry per charger. Without a valid entry the plugin stays inactive. |
| `name` | charger | required | Name of the charger in the logs and of its HomeKit accessory. |
| `host` | charger | required | Local IPv4 address or host name of the charger, without `http://` or port. |
| `enableControl` | charger | `false` | Allows pausing and resuming the charge from the Home app. Off: strictly read-only. |
| `enableEnergy` | charger | `false` | Adds the Matter accessory "Borne" (power and energy). Needs Matter on the bridge. |
| `enableHousePower` | charger | `false` | Adds the Matter sensor "Maison". Needs `enableEnergy` and the V2C clamp meter. |
| `pollIntervalSeconds` | platform | `10` | Reading interval, 5 to 300 s. |

Details:

- **`enableControl`** ("Autorise HomeKit à mettre en pause et reprendre la charge"): adds the outlet "Recharge
  autorisée" (and makes the Matter "Borne" an outlet). Each command sends **one** write and is confirmed by reading
  the charger back. It is refused when the charger is offline, when a command is still being applied, or within 5 s
  of the previous one, and the plugin never retries it. A refused command may be sent again by the Home app and
  applied once the 5 s window has passed: the 5 s rule limits the write rate, it does not cancel a command. Turned
  off, the outlet is removed.
- **`enableEnergy`** ("Affiche la puissance et l'énergie de la recharge dans l'app Maison"): without Matter enabled
  on the bridge running the plugin, it has no effect and the plugin logs one info line.
- **`enableHousePower`** ("Ajoute un capteur « Maison »"): without the clamp meter, the charger's house value is zero
  or meaningless. Without `enableEnergy`, it has no effect (one info line).
- A charger configured twice (same charger, two entries) is used once; the second entry is ignored with a warning.
- Invalid values are ignored or corrected with a warning (for example `pollIntervalSeconds` outside 5 to 300).

## HomeKit accessory

One accessory per charger, named after the charger:

- **"Véhicule branché"** (vehicle plugged in, occupancy sensor): detected while a vehicle is connected.
- **"Recharge en cours"** (charging, occupancy sensor): detected only while power is actually delivered (state C,
  not paused, at least 100 W). The charger stays in state C ("the vehicle requests energy") while paused at 0 W, and
  a resumed charge shows 0 W for a few seconds before the power comes back.
- **"Recharge autorisée"** (charging allowed, outlet, only with `enableControl`): **on** = charging allowed,
  **off** = charge paused. Its **"in use"** indicator follows "Recharge en cours". A refused or unconfirmed command
  shows "No Response" or returns to the real state.

The three services expose a `ConfiguredName`: a name you choose in the Home app is kept across restarts. It does
**not** rename a service the Home app already shows under another name (for example an outlet first added by 0.0.1
and still displayed under the accessory's name): rename it once by hand; that name is then kept.

When the charger cannot be read for 3 polling intervals, the accessory shows "No Response".

## Matter accessories "Borne" and "Maison"

With `enableEnergy` and Matter enabled, the plugin adds **separate Matter accessories**, paired with the Matter code
of the bridge (not the HomeKit code) and fed by the same reading (no extra request):

| Options | "Borne" (charger) | "Maison" (house) |
| --- | --- | --- |
| `enableEnergy` + `enableControl` | **outlet with watts**: on = charging allowed, off = paused; charging power and energy | with `enableHousePower` |
| `enableEnergy` alone | **sensor**: charging power and energy, no command | with `enableHousePower` |

- **"Borne"**: charging power (**0 W while paused**, otherwise the charger's `ChargePower`) and cumulative charging
  energy. As an outlet, turning it off or on pauses or resumes the charge through the same checks as "Recharge
  autorisée" (the two outlets follow each other). A command refused by the plugin (for example within 5 s of the
  previous one) stays refused: with Matter the Home app retries briefly then gives up, whereas with the HomeKit
  outlet it re-sends it until it is applied.
- **"Maison"** (`enableHousePower`, V2C clamp meter): the house consumption without the car, `HousePower −
  ChargePower`, never below 0. With the clamp, `HousePower` is the total grid power, car included (checked during a
  charge: the plugin and the V2C app show the same grid, car and house values). Around a pause, a resume or a large
  change of the charging power, the last stable value is kept for 20 s (the charger does not refresh both powers at
  the same moment).
- **Energy**: integrated by the plugin from the power and saved in the Homebridge storage directory
  (`homebridge-v2c-trydan/energy.json`, `chargeWh` and `houseWh`); it never goes back. With `enableHousePower` off,
  `houseWh` is kept as it was (turned on again, "Maison" resumes from it).
- **Charger offline**: the accessories show "No Response" and the powers "no measurement", 30 s after the last
  reading.
- Changing `enableControl` replaces "Borne" (outlet or sensor: a new accessory to place again, energy kept); turning
  `enableHousePower` off removes "Maison" (turned on again, it is a new accessory, energy kept).

**Where to see them in the Home app** (iOS 27.2.1):

- The outlet "Borne" is a normal outlet tile with its watts.
- A sensor ("Borne" without `enableControl`, "Maison") is a **tile marked "Non géré"** (not supported); open it to
  see the watts. You can **hide** it from the home view (accessory settings); it stays visible in its room.
- **"Maison" is not offered by the pairing assistant** (the Home app does not handle its device type), but it is
  added with the bridge: it appears in the home and is listed with its watts in the details of the home's **"Power"
  summary** ("Alimentation").
- Each accessory counts once in the "Power" summary of its room and of the home: put "Borne" and "Maison" in the
  same room to see the total consumption (car + house). The details of that summary may open **empty** while the
  summary shows the right value (Home app limitation, hypothesis).
- **"Borne" is missing from the details of the home's "Power" summary** (observed with iOS 27.2.1 during a charge of
  about 7 kW): the "Borne" tile shows its watts, its room shows its "Power" summary with "Borne", and the home's total
  is "Maison" + "Borne", but the home's **details** do not list "Borne", whereas they list "Maison" and a Matter
  device paired directly (a light bulb). Hypothesis, from third-party reports: with iOS 27.2, bridged accessories other
  than electrical sensors are not listed one by one in those details, a limitation reported as fixed in iOS 27.3
  ([source](https://keremerkan.dev/posts/homebridge-shelly-matter/)). The plugin does not work around it: exposing
  "Borne" a second time as a sensor would count the charge twice in the totals.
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

- **French names**: the accessories and services ("Véhicule branché", "Recharge en cours", "Recharge autorisée",
  "Borne", "Maison") and the settings form are in French. You can rename them in the Home app.
- **House under-estimated during a charge**: the charger or its clamp seems to under-estimate the house by about
  300 W during a charge or when it starts (observed once: house at 0 W in the plugin **and** in the V2C app, a few
  hundred watts shortly before). "Maison" can then show 0 W or too little; the plugin cannot correct it.
- **Matter in the Home app** (iOS 27.2.1): sensors shown as "Non géré", "Borne" not listed in the home's "Power"
  details (expected to be fixed by iOS 27.3), "Power" details possibly empty, watts possibly missing on the "Borne"
  tile after an update (see [Troubleshooting](#troubleshooting)).
- **Siri**: "turn off all the outlets" **pauses the charge** through "Borne" and "Recharge autorisée". Keep them out
  of such requests (rooms), or avoid the phrase.
- **Schedule**: the charger's schedule is managed by the V2C app and the physical button; the plugin never writes
  `Timer`. A manual start (V2C app or button) disables the schedule. A pause or resume sent by the plugin left the
  schedule on with the vehicle disconnected; its effect with a vehicle connected has not been observed yet. A stop
  with the button keeps the charge paused, even after unplugging, until it is resumed.
- **Energy history**: the energy history of a removed Matter accessory is not carried over to its replacement in the
  Home app (hypothesis: it is Apple's data); the plugin's counters are.
- Tested with one single-phase charger; three-phase chargers and several chargers on one plugin are supported by the
  code but not tested on real hardware.

## Troubleshooting

**The plugin does nothing.** Check that at least one charger has a `name` and a valid `host` (no `http://`, no
port); otherwise the log says `No valid charger configured`. Check that the charger answers
`http://<charger-ip>/RealTimeData` from the Homebridge machine.

**"No Response" in the Home app.** The charger has not been read for 3 polling intervals: it is off, its address
changed (reserve it in the router), or the network is down. The log shows `charger unreachable, now offline` and
`charger back online`. The Home app may keep showing the last state until it is relaunched.

**A pause or resume is refused.** The log says why: charger offline, no recent reading, a previous command still
being applied, or less than 5 s since the previous command. The plugin never retries on its own.

**No Matter accessory.** Check that Matter is enabled on the bridge or child bridge running the plugin (Homebridge
2.5.0 or later) and that `enableEnergy` is on; the log says so in one info line otherwise. Then pair that Matter
bridge in the Home app.

**The "Borne" tile shows no watts after an update** (observed after adding the outlet "Borne" to an already paired
Matter bridge, in development and in production, iOS 27.2.1). The outlet does measure: its power is counted in the
"Power" summary. Remedy observed:

1. In the Home app, **remove the Matter bridge** of the child bridge, then pair it again with its Matter QR code
   from the Homebridge UI. Tell the Matter bridge from the HomeKit bridge **by their content** (the Matter bridge
   holds "Borne" and "Maison", the HomeKit bridge holds the charger accessory with "Véhicule branché"), not by their
   name, which can be the same. Removing it also removes the rooms, favorites and automations of "Borne" and
   "Maison": note them first.
2. If pairing fails and the log shows `commissioned: true`: stop the child bridge, **move** (do not delete) its
   folder `matter/<id>` out of the Homebridge storage directory (keep it until pairing works), then start the child
   bridge again: it shows a new QR code and `commissioned: false`.

**Never share** the QR code or the pairing code (HomeKit or Matter) in a screenshot, an issue or a log excerpt.

**Reporting a problem**: open an issue with the plugin, Homebridge, Node.js and iOS versions and the relevant log
lines (`[V2C Trydan]`), after removing any address, QR code or pairing code.

## Migration from 0.1, 0.2 or 0.3

At the first start of 0.4.0 the plugin reads the energy total of the Matter accessories it replaces, then removes
them; the energy counters never go back. Log, for example: `the Matter accessory "Borne" is removed (replaced by the
outlet "Borne", enableControl is on); its energy total (... kWh) carries over to "Borne"`, then `Matter accessory
"Voiture" removed: replaced by the outlet "Borne" in 0.4.0 ...`.

**From 0.3.0 with `enableEnergy` and `enableControl`** (sensors "Borne" and "Maison", outlet "Voiture"):

1. **To keep "Maison"**, add `"enableHousePower": true` to the charger **in the same configuration change as the
   update** (before the first start of 0.4.0): otherwise 0.4.0 removes "Maison" at its first start, and turning the
   option on later creates a new "Maison" (to place and hide again; its energy is kept). Set this way, "Maison" keeps
   its identity: nothing to redo for it.
2. In the Home app, the sensor **"Borne"** and the outlet **"Voiture"** disappear, with their room, their place in
   the favorites and **the automations that used "Voiture"** (note them before updating). A new outlet **"Borne"**
   (with watts) appears, possibly in the default room.
3. To do by hand: put the outlet "Borne" in its room (with "Maison" for the total), add it to the favorites if
   wanted, recreate the automations. If its tile shows no watts, see [Troubleshooting](#troubleshooting).

**From 0.3.0 with `enableEnergy` alone**: the sensor "Borne" is kept as is; "Maison" too with `enableHousePower`
(otherwise it is removed).

**From 0.1.x or 0.2.0** (outlet "Voiture" with watts, and the 0.2.0 outlet "Maison"): they are removed, their energy
is carried over, and "Borne" (and "Maison" with `enableHousePower`) appear as new accessories; same steps 2 and 3.

"Recharge autorisée" (HomeKit) and its automations are **not affected**. Going back to an earlier version removes the
new accessories and creates the old ones again (new pairing in the Home app); a 0.1.x plugin drops `houseWh` at its
next write of `energy.json`, `chargeWh` is kept.

See [CHANGELOG.md](CHANGELOG.md) for all changes.

## Avoiding accidental taps

A charge was once resumed by an accidental tap on "Recharge autorisée" while opening the accessory settings. To
reduce that risk (Home app settings, no plugin change):

- keep "Recharge autorisée" and the outlet "Borne" out of the **favorites**;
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
