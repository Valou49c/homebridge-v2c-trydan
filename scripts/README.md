# Scripts

Development tools. They are not part of the npm package and need no dependency (Node.js 22.12 or later).

## Package content check: `scripts/check-pack.mjs`

```sh
npm run build && npm run check:pack
```

Runs `npm pack --dry-run --json` (no archive written) and fails when the package would contain anything other than
`LICENSE`, `README.md`, `config.schema.json`, `package.json` and `dist/**`, or misses one of them. Run by the CI.

## Fake charger: `scripts/fake-charger.mjs`

A simulated Trydan for a **development** Homebridge instance, to try the plugin and the Matter accessories without a
real charger. It needs no build.

```sh
npm run dev:fake-charger                                   # = node scripts/fake-charger.mjs --port 18080
node scripts/fake-charger.mjs --port 18080 --scenario charging
```

Then configure a charger with `"host": "127.0.0.1:18080"` in a development Homebridge instance (for example
`npm run build && homebridge -D -U <test storage directory> -P .`, with its own `config.json`, ports and bridge
username, never your production instance).

- It **listens on `127.0.0.1` only** (hard-coded: no option can change the address) and **never sends any request**:
  it cannot reach a real charger. Port 1024 to 65535 (default 8080; the npm script uses 18080).
- The plugin reads it with `"host": "127.0.0.1:<port>"`: a port is accepted for `127.0.0.1` and for no other address
  (`isValidHost`), and this form is not offered in the configuration form.
- It answers `GET /RealTimeData` (anonymized tokens `FAKE_CHARGER_1`, `FAKE_SSID`, firmware `fake`) and
  `GET /write/Paused=0|1` (applied, answers `OK`, like firmware 2.5.2). `GET /write/Locked=0|1` and
  `/write/Timer=0|1` set that field only (answer `OK`): their real effect is not known yet, so **no interaction is
  simulated** (the charge does not stop, `Paused` is unchanged). Any other `/write/` keyword or value: 403, nothing
  changed. Anything else: 404; any method other than GET: 405. Each request is printed (method, path, status).
- Scenarios (`--scenario`): `cycle` (default: vehicle unplugged 60 s, plugged 60 s, then charging), `idle`,
  `connected`, `charging`, `paused`, `direct` (the other house formula hypothesis), `flaky` (below).
- Scenario `flaky`: `cycle`, but every request (reads and writes) is answered late, like a charger with a weak
  Wi-Fi signal: half of them after 10 s (beyond the plugin's 8 s timeout: a failed read; a write is then not
  applied), the others after 0 to 4.5 s. Each line shows the delay (`flaky: <ms> ms`). The tiles should almost never
  show "No Response".
- Simulated from the observations of the real charger: state C kept while paused, `ChargePower` keeps the pre-pause
  value for 15 s, a resume shows 0 W for 5 s then ramps up to 7.2 kW over 20 s, a varying house load added to
  `HousePower`, `ChargeEnergy` accumulating while charging and reset when the vehicle is unplugged.
- **Alerts, typed in its terminal** (applied from the next reading; `help` lists them): `slave <0-99>` (`SlaveError`,
  clamp meter), `locked <0|1>` (`Locked`, charger disabled), `timer <0|1>` (`Timer`, schedule), `state <4|5|6>`
  (`ChargeState` forced, at 0 W), `state auto` (back to the scenario), `status`.

Stop it with Ctrl+C.
