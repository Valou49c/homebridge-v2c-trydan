// Fake V2C Trydan for a development Homebridge instance. Pure library: importing it performs
// no I/O. Entry point: scripts/fake-charger.mjs.
//
// It ONLY listens on 127.0.0.1 (hard-coded, not configurable) and never sends any request. It answers:
// - GET /RealTimeData: a RealTimeData payload (anonymized tokens, firmware "fake") from a scenario;
// - GET /write/Paused=0 and /write/Paused=1: applied to the simulated state ("OK"), like firmware 2.5.2;
// - GET /write/Locked=0|1 and /write/Timer=0|1: the field only is set ("OK"), as the terminal commands
//   `locked` and `timer` do. The real effect of these writes is NOT known (to observe, ADR 0004): no
//   interaction is simulated (the charge does not stop, Paused and the scenario are unchanged);
// - any other /write/ keyword or value: 403, nothing changed; anything else: 404; any other method: 405.
//
// Simulated behaviour, from the observations of the real charger (docs/v2c-api-observations.md):
// - ChargeState stays 2 (C) while paused; ChargePower keeps the pre-pause value for 15 s, then 0;
// - a resume shows 0 W for 5 s, then ramps up to the maximum power over 20 s;
// - house load without the car: varies between 400 and 950 W (10 min period), plus a 2 kW step for 3 min
//   every 15 min (kettle, oven);
// - cycle: HousePower = house + ChargePower, the charge part 5 s late (ChargePower drops first after a
//   pause: a few seconds of "house" at about 7 kW with the subtract strategy, as observed);
//   GridPower = HousePower. direct: same states, but HousePower = house only and GridPower = house + charge
//   (the other house formula hypothesis). No PV, no battery;
// - ChargeEnergy (kWh) accumulates while power is delivered and resets when the vehicle is unplugged;
// - flaky: cycle, but every request (reads and writes) is answered late, like the slow charger of the
//   diagnosis (ADR 0005): half of them after FLAKY_DROP_DELAY_MS (after the plugin's 8 s timeout), the others
//   after 0 to FLAKY_MAX_DELAY_MS. A write is applied when its answer is sent, not if the client has given up.
//
// Alerts (typed in the fake charger's terminal, applied from the next reading; see FAKE_CHARGER_COMMANDS):
// SlaveError (clamp meter), Locked (charger disabled), Timer (schedule) and ChargeState 4, 5 or 6 (no power then).

import { createServer } from 'node:http';

export const LISTEN_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8080;
export const SCENARIOS = Object.freeze(['cycle', 'direct', 'idle', 'connected', 'charging', 'paused', 'flaky']);
export const FAKE_CHARGER_USAGE = `Usage: node scripts/fake-charger.mjs [--port <1024-65535>] [--scenario ${SCENARIOS.join('|')}]
  Listens on ${LISTEN_HOST} only (default port ${DEFAULT_PORT}). Plugin host: "${LISTEN_HOST}:<port>".`;

export const MAX_POWER_W = 7200;
export const HOUSE_MIN_W = 400;
export const HOUSE_MAX_W = 950;
export const HOUSE_PERIOD_MS = 10 * 60_000;
export const HOUSE_STEP_W = 2000;
export const HOUSE_STEP_EVERY_MS = 15 * 60_000;
export const HOUSE_STEP_MS = 3 * 60_000;
/** flaky: share of requests answered only after FLAKY_DROP_DELAY_MS */
export const FLAKY_DROP_PROBABILITY = 0.5;
/** flaky: longer than the plugin's read timeout (8 s): seen as a timeout */
export const FLAKY_DROP_DELAY_MS = 10_000;
/** flaky: the other requests are answered after 0 to this delay */
export const FLAKY_MAX_DELAY_MS = 4_500;

/**
 * flaky: delay before answering one request, in ms.
 *
 * @param {() => number} random uniform in [0, 1)
 */
export function flakyDelayMs(random) {
  return random() < FLAKY_DROP_PROBABILITY ? FLAKY_DROP_DELAY_MS : Math.round(random() * FLAKY_MAX_DELAY_MS);
}

/** HousePower includes the charge this late (cycle) */
export const HOUSE_LAG_MS = 5_000;
export const PAUSE_LAG_MS = 15_000;
export const RESUME_DELAY_MS = 5_000;
export const RAMP_MS = 20_000;
/**
 * House load without the car at `elapsed` ms since the start, in W.
 *
 * @param {number} elapsed
 */
export function houseBaseW(elapsed) {
  const wave = HOUSE_MIN_W + ((HOUSE_MAX_W - HOUSE_MIN_W) / 2) * (1 - Math.cos((2 * Math.PI * elapsed) / HOUSE_PERIOD_MS));
  const step = elapsed % HOUSE_STEP_EVERY_MS >= HOUSE_STEP_EVERY_MS - HOUSE_STEP_MS ? HOUSE_STEP_W : 0;
  return Math.round((wave + step) * 100) / 100;
}

export const FAKE_CHARGER_COMMANDS = `Commands (applied from the next reading):
  slave <0-99>      SlaveError (clamp meter): 0 no error, 4 waiting Wi-Fi, 7 slave not found, 10 clamp not connected...
  locked <0|1>      Locked: 1 = charger disabled
  timer <0|1>       Timer: 1 = schedule enabled
  state <4|5|6>     ChargeState forced to 4 (fail), 5 (ground fail) or 6 (ventilation required), at 0 W
  state auto        back to the scenario's ChargeState
  status            current values
  help              this list`;

/**
 * @typedef {object} FakeAlerts
 * @property {number} slaveError
 * @property {0 | 1} locked
 * @property {0 | 1} timer
 * @property {4 | 5 | 6 | undefined} forcedState
 */

/** cycle and direct: vehicle unplugged 60 s, plugged 60 s, then charging (a pause and a resume can be sent from HomeKit) */
export const CYCLE_UNPLUGGED_MS = 60_000;
export const CYCLE_CONNECTED_MS = 60_000;

/**
 * @typedef {object} FakeState
 * @property {0 | 1 | 2} chargeState
 * @property {0 | 1} paused
 * @property {number | undefined} pausedAt ms
 * @property {number | undefined} resumedAt ms
 * @property {number} powerBeforePause W
 * @property {number} energyKWh
 * @property {number} chargeTimeS
 * @property {number} lastTick ms
 */

/**
 * Simulated charger. `now` is injected (ms).
 */
export class FakeCharger {
  /** @type {FakeState} */
  #state;
  /** @type {string} */
  #scenario;
  /** @type {number} */
  #startedAt;
  /** @type {FakeAlerts} */
  #alerts = { slaveError: 0, locked: 0, timer: 0, forcedState: undefined };

  /** cycle, direct or flaky */
  get #cycles() {
    return this.#scenario === 'cycle' || this.#scenario === 'direct' || this.#scenario === 'flaky';
  }

  /**
   * @param {string} scenario
   * @param {number} now
   */
  constructor(scenario, now) {
    if (!SCENARIOS.includes(scenario)) {
      throw new TypeError('unknown scenario');
    }
    this.#scenario = scenario;
    this.#startedAt = now;
    this.#state = {
      chargeState: scenario === 'idle' || this.#cycles ? 0 : scenario === 'connected' ? 1 : 2,
      paused: scenario === 'paused' ? 1 : 0,
      pausedAt: scenario === 'paused' ? now - PAUSE_LAG_MS : undefined,
      resumedAt: scenario === 'charging' ? now - RESUME_DELAY_MS - RAMP_MS : undefined,
      powerBeforePause: 0,
      energyKWh: 0,
      chargeTimeS: 0,
      lastTick: now,
    };
  }

  /**
   * Charging power at `now`, in W.
   *
   * @param {number} now
   */
  power(now) {
    const s = this.#state;
    if (s.chargeState !== 2) {
      return 0;
    }
    if (s.paused === 1) {
      return s.pausedAt !== undefined && now - s.pausedAt < PAUSE_LAG_MS ? s.powerBeforePause : 0;
    }
    const since = s.resumedAt === undefined ? Number.POSITIVE_INFINITY : now - s.resumedAt;
    if (since < RESUME_DELAY_MS) {
      return 0;
    }
    return Math.round(Math.min(1, (since - RESUME_DELAY_MS) / RAMP_MS) * MAX_POWER_W * 100) / 100;
  }

  /** @param {number} now */
  #advance(now) {
    const s = this.#state;
    if (this.#cycles) {
      const elapsed = now - this.#startedAt;
      const target = elapsed < CYCLE_UNPLUGGED_MS ? 0 : elapsed < CYCLE_UNPLUGGED_MS + CYCLE_CONNECTED_MS ? 1 : 2;
      if (target === 2 && s.chargeState !== 2) {
        s.resumedAt = now;
      }
      s.chargeState = /** @type {0 | 1 | 2} */ (target);
    }
    const dt = Math.max(0, now - s.lastTick);
    const powerW = this.power(s.lastTick);
    if (s.chargeState === 2) {
      s.energyKWh += (powerW * dt) / 3_600_000_000;
      s.chargeTimeS += dt / 1000;
    } else if (s.chargeState === 0) {
      s.energyKWh = 0;
      s.chargeTimeS = 0;
    }
    s.lastTick = now;
  }

  /**
   * Applies Paused=0 or Paused=1.
   *
   * @param {0 | 1} value
   * @param {number} now
   */
  setPaused(value, now) {
    this.#advance(now);
    const s = this.#state;
    if (value === s.paused) {
      return;
    }
    if (value === 1) {
      s.powerBeforePause = this.power(now);
      s.pausedAt = now;
    } else {
      s.resumedAt = now;
    }
    s.paused = value;
  }

  /**
   * Applies one terminal command (FAKE_CHARGER_COMMANDS). Returns the answer to print.
   *
   * @param {string} line
   * @returns {string}
   */
  command(line) {
    const [verb, value, extra] = line.trim().split(/\s+/);
    const a = this.#alerts;
    const status = () => `SlaveError ${a.slaveError}, Locked ${a.locked}, Timer ${a.timer}, ChargeState ${a.forcedState ?? 'from the scenario'}`;
    if (extra !== undefined) {
      return `unexpected argument ${extra}; type help`;
    }
    if (verb === 'slave' && value !== undefined && /^\d{1,2}$/.test(value)) {
      a.slaveError = Number(value);
    } else if (verb === 'locked' && (value === '0' || value === '1')) {
      a.locked = value === '1' ? 1 : 0;
    } else if (verb === 'timer' && (value === '0' || value === '1')) {
      a.timer = value === '1' ? 1 : 0;
    } else if (verb === 'state' && (value === '4' || value === '5' || value === '6')) {
      a.forcedState = /** @type {4 | 5 | 6} */ (Number(value));
    } else if (verb === 'state' && value === 'auto') {
      a.forcedState = undefined;
    } else if (verb === 'status' && value === undefined) {
      return status();
    } else if (verb === 'help' && value === undefined) {
      return FAKE_CHARGER_COMMANDS;
    } else if (verb === undefined || verb === '') {
      return '';
    } else {
      return `unknown command "${line.trim()}"; type help`;
    }
    return `ok: ${status()}`;
  }

  /**
   * RealTimeData payload at `now`.
   *
   * @param {number} now
   * @returns {Record<string, unknown>}
   */
  payload(now) {
    this.#advance(now);
    const s = this.#state;
    const forced = this.#alerts.forcedState;
    const chargePower = forced === undefined ? this.power(now) : 0;
    const current = chargePower > 0 ? Math.round((chargePower / 230) * 100) / 100 : 0;
    const base = houseBaseW(now - this.#startedAt);
    const round = (/** @type {number} */ value) => Math.round(value * 100) / 100;
    const direct = this.#scenario === 'direct';
    const house = direct || forced !== undefined ? base : round(base + this.power(now - HOUSE_LAG_MS));
    const grid = direct ? round(base + chargePower) : house;
    return {
      ID: 'FAKE_CHARGER_1',
      FirmwareVersion: 'fake',
      ChargeState: forced ?? s.chargeState,
      ReadyState: s.chargeState === 0 ? 0 : chargePower > 0 ? 0 : 1,
      ChargePower: chargePower,
      ChargeEnergy: Math.round(s.energyKWh * 100) / 100,
      SlaveError: this.#alerts.slaveError,
      ChargeTime: Math.round(s.chargeTimeS),
      HousePower: house,
      FVPower: 0,
      BatteryPower: 0,
      GridPower: grid,
      Paused: s.paused,
      Locked: this.#alerts.locked,
      Timer: this.#alerts.timer,
      Intensity: s.chargeState === 2 && s.paused === 0 ? 32 : 0,
      Dynamic: 0,
      MinIntensity: 6,
      MaxIntensity: 32,
      PauseDynamic: 0,
      DynamicPowerMode: 0,
      ContractedPower: 6000,
      VoltageInstallation: 230,
      VoltageMeasure_L1: s.chargeState === 2 ? 230.1 : 0,
      IntensityMeasure_L1: current,
      LogoLED: 1,
      LightLED: 100,
      SSID: 'FAKE_SSID',
      IP: LISTEN_HOST,
    };
  }
}

/**
 * @param {ReadonlyArray<string>} argv
 * @returns {{ port: number, scenario: string } | string}
 */
export function parseArgs(argv) {
  let port = DEFAULT_PORT;
  let scenario = 'cycle';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--port' && value !== undefined) {
      if (!/^\d{4,5}$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
        return 'invalid --port (1024 to 65535)';
      }
      port = Number(value);
      i++;
    } else if (arg === '--scenario' && value !== undefined) {
      if (!SCENARIOS.includes(value)) {
        return 'invalid --scenario';
      }
      scenario = value;
      i++;
    } else {
      return `unexpected argument ${arg ?? ''}`;
    }
  }
  return { port, scenario };
}

/**
 * Starts the HTTP server on 127.0.0.1 (never another address).
 *
 * `random` (flaky delays) is injectable for tests; `wait` too (default: a timer cleared when the server closes).
 *
 * @param {{ port: number, scenario: string, now?: () => number, log?: (line: string) => void,
 *   random?: () => number, wait?: (ms: number) => Promise<void> }} options
 * @returns {Promise<{ server: import('node:http').Server, port: number, charger: FakeCharger }>}
 */
export async function startFakeCharger(options) {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const random = options.random ?? Math.random;
  const charger = new FakeCharger(options.scenario, now());
  /** @type {Set<NodeJS.Timeout>} */
  const timers = new Set();
  const wait = options.wait ?? ((/** @type {number} */ ms) => new Promise((resolve) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      resolve(undefined);
    }, ms);
    timers.add(timer);
  }));
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} path
   * @param {string} [note]
   */
  function handle(req, res, path, note = '') {
    const reply = (/** @type {number} */ status, /** @type {string} */ body, type = 'text/plain') => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
      log(`${req.method ?? '?'} ${path} -> ${status}${note}`);
    };
    if (req.method !== 'GET') {
      reply(405, 'Method Not Allowed');
      return;
    }
    if (path === '/RealTimeData') {
      reply(200, JSON.stringify(charger.payload(now())), 'application/json');
      return;
    }
    const write = /^\/write\/([A-Za-z]+)=(.*)$/.exec(path);
    if (write !== null) {
      if (write[1] === 'Paused' && (write[2] === '0' || write[2] === '1')) {
        charger.setPaused(write[2] === '1' ? 1 : 0, now());
        reply(200, '"OK"');
      } else if ((write[1] === 'Locked' || write[1] === 'Timer') && (write[2] === '0' || write[2] === '1')) {
        // Field only, no simulated interaction (real behaviour unknown)
        charger.command(`${write[1].toLowerCase()} ${write[2]}`);
        reply(200, '"OK"');
      } else {
        reply(403, 'Forbidden');
      }
      return;
    }
    reply(404, 'Not Found');
  }
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    if (options.scenario !== 'flaky') {
      handle(req, res, path);
      return;
    }
    const delay = flakyDelayMs(random);
    wait(delay).then(() => {
      if (req.socket.destroyed) {
        // The client gave up (timeout): nothing is applied, as if the request had been lost
        log(`${req.method ?? '?'} ${path} -> no answer (flaky: ${delay} ms, client gone)`);
        return;
      }
      handle(req, res, path, ` (flaky: ${delay} ms)`);
    }, () => undefined);
  });
  server.on('close', () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, LISTEN_HOST, () => resolve(undefined));
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : options.port;
  return { server, port, charger };
}
