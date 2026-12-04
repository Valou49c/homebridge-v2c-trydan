import type { API, DynamicPlatformPlugin, Logging, MatterAccessory, PlatformAccessory, PlatformConfig } from 'homebridge';

import { parseConfig } from './config.js';
import type { ChargerConfig, PluginConfig } from './config.js';
import { CommandController, ControlRefusedError } from './control/commandController.js';
import type { CommandDisplay, CommandKind, CommandSource, CommandWriter, OutletDisplay } from './control/commandController.js';
import { displayedChargePowerW, matterPowerValues } from './energy/chargePower.js';
import { EnergyIntegrator } from './energy/energyIntegrator.js';
import { EnergyStore } from './energy/energyStore.js';
import { HouseSmoother, housePowerW, matterHouseValues } from './energy/housePower.js';
import { ChargerAccessory } from './homekit/chargerAccessory.js';
import type { ChargeControl, ChargerAccessoryOptions } from './homekit/chargerAccessory.js';
import { chargeNowValue, outletOnValue } from './homekit/mapping.js';
import type { BridgedAccessory, MatterLike } from './matter/bridgedAccessory.js';
import { CHARGER_OUTLET_UUID_SUFFIX, ChargerOutlet } from './matter/chargerOutlet.js';
import { CHARGE_NOW_UUID_SUFFIX, ChargeNowOutlet, ChargerLock, LOCK_UUID_SUFFIX } from './matter/commandTiles.js';
import type { CommandTileOptions } from './matter/commandTiles.js';
import { CHARGER_UUID_SUFFIX, EnergySensor, HOUSE_UUID_SUFFIX } from './matter/energySensor.js';
import { NAMES, namesFor } from './i18n.js';
import type { Names } from './i18n.js';
import { LEGACY_ACCESSORIES } from './matter/legacy.js';
import type { RetiredAccessory } from './matter/legacy.js';
import { ChargerPoller, realScheduler, staleAfterMs } from './polling/poller.js';
import type { ChargerReader, Scheduler } from './polling/poller.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { serialFromDeviceId, uuidSeed } from './v2c/identity.js';
import { describeError } from './v2c/errors.js';
import { LocalV2cClient } from './v2c/localClient.js';
import { hasClampError } from './v2c/alerts.js';
import { ChargeState } from './v2c/types.js';
import type { RealTimeReading } from './v2c/types.js';

/** Homebridge version whose Matter API (electrical measurement clusters, cache semantics) the plugin was built against */
export const MIN_MATTER_HOMEBRIDGE = '2.5.0';


/** Commands enabled by the options of a charger (ADR 0002, ADR 0004) */
export function commandsOf(charger: ChargerConfig): ReadonlySet<CommandKind> {
  const commands = new Set<CommandKind>();
  if (charger.enableControl) {
    commands.add('pause');
  }
  if (charger.enableLockControl) {
    commands.add('lock');
  }
  if (charger.enableScheduleControl) {
    commands.add('chargeNow');
  }
  return commands;
}

/** A replaced accessory of this charger, with its UUID */
type Retired = RetiredAccessory & { uuid: string; legacy: boolean };

/** Optional dependencies, injected by tests only (Homebridge passes three arguments). */
export interface PlatformDeps {
  /** allowWrites is true only for a charger with enableControl, enableLockControl or enableScheduleControl on */
  createClient?: (host: string, options: { allowWrites: boolean }) => ChargerReader & CommandWriter;
  scheduler?: Scheduler;
  now?: () => number;
  /** Homebridge storage directory (default: api.user.storagePath()) */
  storagePath?: string;
  /** Runs a callback after a Matter handler has returned (default: setImmediate) */
  defer?: (callback: () => void) => void;
}

/** Energy over Matter of one charger (enableEnergy and Matter enabled). */
interface EnergyBinding {
  /** Store key: the hashed serial */
  key: string;
  /** Charger accessory: charging power and energy (chargeWh); the outlet with enableControl, otherwise the sensor */
  charger: ChargerOutlet | EnergySensor;
  integrator: EnergyIntegrator;
  /** House sensor: house without the car, smoothed (houseWh); only with enableHousePower */
  house: EnergySensor | undefined;
  /** Matter "Charger lock" (DoorLock), only with enableLockControl */
  lock: ChargerLock | undefined;
  /** Matter "Charge now" (OnOffOutlet without measurement), only with enableScheduleControl */
  chargeNow: ChargeNowOutlet | undefined;
  /** Always present: without enableHousePower it is not fed, and houseWh is kept as it was */
  houseIntegrator: EnergyIntegrator;
  smoother: HouseSmoother;
  /** Replaced accessories of this charger (earlier versions, or the other charger type, or the house sensor when off) */
  retired: Retired[];
  /** Settles once the replaced totals have been read and the accessories registered (never rejects) */
  ready: Promise<void>;
  /**
   * Current session, from the vehicle plugged in (state not A) to unplugged (state A), pauses included, as
   * ChargeEnergy ("energy of the current session"). Undefined while unplugged. Kept in memory only.
   */
  session: { startWh: number; lastChargeEnergyKWh: number | undefined; partial: boolean } | undefined;
  /** True while power is delivered (state C, not paused): the totals are saved when it stops */
  delivering: boolean;
  /** False until the first reading of this run (a session already in progress is "partial") */
  seen: boolean;
  /** Fires when the last reading becomes stale (staleAfterMs): no measurement, unreachable */
  staleTimer: unknown;
}

/** Persisted in Homebridge's accessory cache: never the raw charger ID. */
interface ChargerContext {
  host?: string;
  name?: string;
  serial?: string;
}

interface Binding {
  charger: ChargerConfig;
  poller: ChargerPoller;
  /** Only when enableControl, enableLockControl or enableScheduleControl is on; it accepts those commands only */
  controller: CommandController | undefined;
  handler: ChargerAccessory | undefined;
  /** UUID confirmed by a successful reading during this session */
  uuid: string | undefined;
  /** Same charger as another configured entry: ignored */
  ignored: boolean;
  missingIdWarned: boolean;
  /** Only with enableEnergy and Matter enabled, once the charger has been identified */
  energy: EnergyBinding | undefined;
}

/**
 * V2C Trydan dynamic platform (read-only).
 * - Without any valid charger it stays inactive and registers no handler. With no charger at all (`chargers` absent or
 *   empty: the user removed them), it removes its cached HomeKit and Matter accessories once Homebridge has finished
 *   launching. With chargers that are all invalid (a typing error), it removes nothing.
 * - One poller per charger; an accessory is created or found at the first successful reading,
 *   with a UUID derived from the charger ID (it survives IP and name changes).
 * - A cached accessory is removed only once every configured charger has been read at least once
 *   during the session and its UUID matches none of them.
 */
export class V2CTrydanPlatform implements DynamicPlatformPlugin {
  /** Accessories known to Homebridge (restored from cache or registered), keyed by UUID */
  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  public readonly settings: PluginConfig | undefined;
  readonly #deps: PlatformDeps;
  readonly #bindings: Binding[] = [];
  #pruned = false;
  /** api.matter when Matter is enabled for this bridge, otherwise undefined (no Matter code runs) */
  #matter: MatterLike | undefined;
  /** Matter accessories restored from Homebridge's cache, keyed by UUID */
  readonly #matterCache = new Map<string, MatterAccessory>();
  #energyStore: EnergyStore | undefined;
  #now: () => number = () => Date.now();
  #scheduler: Scheduler = realScheduler;
  #intervalMs = 0;
  /** Names of the accessories and services created now (option language); cached ones keep theirs */
  #names: Readonly<Names> = NAMES.en;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
    deps: PlatformDeps = {},
  ) {
    this.#deps = deps;
    const { config: parsed, errors } = parseConfig(config);
    if (parsed.chargers.length === 0) {
      const details = errors.map((error) => `${error.field} ${error.reason}`).join(', ');
      const raw: unknown = (config as { chargers?: unknown }).chargers;
      const none = raw === undefined || (Array.isArray(raw) && raw.length === 0);
      this.log.warn(`No valid charger configured: the V2C Trydan plugin stays inactive.${details === '' ? '' : ` (${details})`}`
        + (none ? '' : ' Cached accessories are kept; to remove them, empty the chargers list.'));
      if (none) {
        // The cache is restored before didFinishLaunching, and Matter accepts no change before it
        this.api.on('didFinishLaunching', () => this.#removeAllCached());
      }
      return;
    }
    for (const error of errors) {
      this.log.warn(`${error.message}: this setting is ignored or corrected.`);
    }
    this.settings = parsed;
    this.#names = namesFor(parsed.language);

    this.api.on('didFinishLaunching', () => this.#start(parsed));
    this.api.on('shutdown', () => this.#stop());
  }

  /** Invoked by Homebridge for each accessory restored from the cache at startup. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  /** Invoked by Homebridge for each Matter accessory restored from its cache (Matter enabled only). */
  configureMatterAccessory(accessory: MatterAccessory): void {
    this.#matterCache.set(accessory.UUID, accessory);
  }

  /** No charger configured at all: removes every cached accessory of this platform (HomeKit, and Matter when usable). */
  #removeAllCached(): void {
    const hapStale = [...this.accessories.values()];
    if (hapStale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, hapStale);
      this.accessories.clear();
    }
    const matter = this.#usableMatter();
    const matterStale = matter === undefined ? [] : [...this.#matterCache.values()];
    this.#matterCache.clear();
    const report = (matterRemoved: number) => {
      const total = hapStale.length + matterRemoved;
      if (total > 0) {
        this.log.info(`No charger configured: ${total} cached accessor${total === 1 ? 'y' : 'ies'} removed `
          + `(${hapStale.length} HomeKit, ${matterRemoved} Matter)`);
      }
    };
    if (matter === undefined || matterStale.length === 0) {
      report(0);
      return;
    }
    matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, matterStale)
      .then(() => report(matterStale.length))
      .catch((error: unknown) => {
        report(0);
        this.log.warn(`Matter accessories could not be removed (${describeError(error)})`);
      });
  }

  /** api.matter when Matter is enabled for this bridge and Homebridge is recent enough, otherwise undefined. */
  #usableMatter(): MatterLike | undefined {
    let enabled: boolean;
    try {
      enabled = this.api.isMatterEnabled?.() === true && this.api.matter !== undefined;
    } catch {
      enabled = false;
    }
    return enabled && this.api.versionGreaterOrEqual?.(MIN_MATTER_HOMEBRIDGE) === true ? this.api.matter : undefined;
  }

  #start(settings: PluginConfig): void {
    const count = (pick: (charger: ChargerConfig) => boolean) => settings.chargers.filter(pick).length;
    const controls = [
      [count((charger) => charger.enableControl), 'pause/resume'],
      [count((charger) => charger.enableLockControl), 'lock'],
      [count((charger) => charger.enableScheduleControl), 'Charge now'],
    ].filter(([n]) => n !== 0).map(([n, what]) => `${what} control enabled for ${n}`);
    this.log.info(`${settings.chargers.length} charger(s) configured, polling every ${settings.pollIntervalSeconds} s, `
      + (controls.length === 0 ? 'read-only' : controls.join(', ')));
    const createClient = this.#deps.createClient
      ?? ((host: string, options: { allowWrites: boolean }) => new LocalV2cClient({ host, allowWrites: options.allowWrites }));
    const scheduler = this.#deps.scheduler ?? realScheduler;
    this.#scheduler = scheduler;
    const now = this.#deps.now ?? (() => Date.now());
    this.#now = now;
    this.#intervalMs = settings.pollIntervalSeconds * 1000;
    const claimed = new Set<string>();
    this.#startMatter(settings, now);
    for (const charger of settings.chargers.filter((entry) => entry.enableHousePower && !entry.enableEnergy)) {
      this.log.info(`${charger.name}: enableHousePower has no effect without enableEnergy`);
    }

    for (const charger of settings.chargers) {
      // The write-capable client exists only for a controllable charger (ADR 0002, ADR 0004); the controller accepts
      // the enabled commands only
      const commands = commandsOf(charger);
      const client = createClient(charger.host, { allowWrites: commands.size > 0 });
      // Filled right below; readings only arrive after start()
      const slot: { binding?: Binding } = {};
      const poller = new ChargerPoller({
        name: charger.name,
        host: charger.host,
        client,
        intervalMs: settings.pollIntervalSeconds * 1000,
        log: this.log,
        scheduler,
        now,
        onReading: (reading) => {
          if (slot.binding !== undefined) {
            this.#onReading(slot.binding, reading);
          }
        },
        onFailure: () => {
          if (slot.binding !== undefined) {
            this.#onPollFailure(slot.binding);
          }
        },
        commandInProgress: () => slot.binding?.controller?.busy === true,
        commandOrigin: () => slot.binding?.controller?.commandOrigin ?? 'HomeKit',
        lateCommandApplied: (paused) => slot.binding?.controller?.takeLateApplication(paused) === true,
        alerts: {
          clampUsed: charger.enableEnergy && charger.enableHousePower,
          control: charger.enableControl,
          lockControl: charger.enableLockControl,
          chargeNow: charger.enableScheduleControl,
          scheduleShown: charger.showSchedule,
        },
      });
      const binding: Binding = {
        charger,
        poller,
        controller: commands.size > 0
          ? new CommandController({
            name: charger.name,
            host: charger.host,
            client,
            poller,
            log: this.log,
            now,
            commands,
            sleep: (ms) => new Promise<void>((resolve) => {
              scheduler.setTimeout(resolve, ms);
            }),
          })
          : undefined,
        handler: undefined,
        uuid: undefined,
        ignored: false,
        missingIdWarned: false,
        energy: undefined,
      };
      slot.binding = binding;

      // Provisional attachment (by host, then by name): shows "No Response" until the first reading
      const provisional = this.#findProvisional(charger, claimed);
      if (provisional !== undefined) {
        claimed.add(provisional.UUID);
        binding.handler = this.#attach(provisional, binding, this.#context(provisional).serial);
        this.log.info(`${charger.name}: accessory restored from cache, waiting for the first reading`);
      }
      this.#bindings.push(binding);
    }

    for (const binding of this.#bindings) {
      binding.poller.start();
    }
  }

  #stop(): void {
    for (const binding of this.#bindings) {
      binding.poller.stop();
      if (binding.energy?.staleTimer !== undefined) {
        this.#scheduler.clearTimeout(binding.energy.staleTimer);
        binding.energy.staleTimer = undefined;
      }
      if (binding.energy !== undefined) {
        this.#saveTotals(binding.energy);
      }
    }
    this.#energyStore?.flush(true);
  }

  /** Matter detection (ADR 0003): energy accessories only when Matter is enabled for this bridge. */
  #startMatter(settings: PluginConfig, now: () => number): void {
    const wanted = settings.chargers.filter((charger) => charger.enableEnergy).length;
    let enabled: boolean;
    try {
      enabled = this.api.isMatterEnabled?.() === true && this.api.matter !== undefined;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      if (wanted > 0) {
        this.log.info('enableEnergy is set but Matter is not enabled on this bridge: the Matter energy accessories '
          + 'are not created (enable Matter on the child bridge to use them)');
      }
      return;
    }
    if (this.api.versionGreaterOrEqual?.(MIN_MATTER_HOMEBRIDGE) !== true) {
      if (wanted > 0) {
        this.log.info(`enableEnergy needs Homebridge ${MIN_MATTER_HOMEBRIDGE} or later (Matter API): `
          + 'the Matter energy accessories are not created');
      }
      return;
    }
    this.#matter = this.api.matter;
    if (wanted === 0) {
      return;
    }
    const storagePath = this.#deps.storagePath ?? this.api.user.storagePath();
    this.#energyStore = new EnergyStore({
      storagePath,
      now,
      onError: (operation, error) => this.log.warn(`Energy totals could not be ${operation === 'read' ? 'read' : 'saved'} (${describeError(error)})`),
    });
    this.#energyStore.load();
    this.log.info(`Energy over Matter enabled for ${wanted} charger(s) (charger: outlet with enableControl, `
      + 'sensor otherwise; house sensor with enableHousePower)');
  }

  #context(accessory: PlatformAccessory): ChargerContext {
    return accessory.context as ChargerContext;
  }

  #findProvisional(charger: ChargerConfig, claimed: ReadonlySet<string>): PlatformAccessory | undefined {
    const candidates = [...this.accessories.values()].filter((accessory) => !claimed.has(accessory.UUID));
    return candidates.find((accessory) => this.#context(accessory).host?.toLowerCase() === charger.host.toLowerCase())
      ?? candidates.find((accessory) => this.#context(accessory).name === charger.name);
  }

  #attach(accessory: PlatformAccessory, binding: Binding, serial: string | undefined): ChargerAccessory {
    const handler = new ChargerAccessory({
      hap: this.api.hap,
      accessory,
      serial,
      isFresh: () => binding.poller.isFresh(),
      control: this.#hapControl(binding),
      trace: { log: this.log, name: binding.charger.name, origin: 'HomeKit' },
      names: this.#names,
      showSchedule: binding.charger.showSchedule,
      ...this.#tileControls(binding),
    });
    if (handler.removedOutlet) {
      this.log.info(`${binding.charger.name}: "${handler.outletName}" removed (enableControl is off)`);
    } else if (binding.charger.enableControl) {
      this.log.info(`${binding.charger.name}: control enabled ("${handler.outletName}": pause and resume only)`);
    }
    if (handler.removedSchedule) {
      this.log.info(`${binding.charger.name}: "${handler.scheduleName}" removed (showSchedule is off)`);
    }
    for (const [tile, option] of [[handler.lockTile, 'enableLockControl'], [handler.chargeNowTile, 'enableScheduleControl']] as const) {
      if (tile.removed) {
        this.log.info(`${binding.charger.name}: "${tile.name}" removed (${option} is off)`);
      } else if (tile.service !== undefined) {
        this.log.info(`${binding.charger.name}: "${tile.name}" enabled (${option})`);
      }
    }
    if (handler.removedOutlet || handler.removedSchedule || handler.lockTile.removed || handler.chargeNowTile.removed) {
      this.api.updatePlatformAccessories([accessory]);
    }
    return handler;
  }

  #onReading(binding: Binding, reading: RealTimeReading): void {
    if (binding.ignored) {
      return;
    }
    if (reading.deviceId === undefined) {
      if (!binding.missingIdWarned) {
        binding.missingIdWarned = true;
        this.log.warn(`${binding.charger.name}: the charger did not report an identifier; its accessory cannot be created`);
      }
      return;
    }
    const uuid = this.api.hap.uuid.generate(uuidSeed(reading.deviceId));
    if (binding.uuid !== uuid && !this.#bind(binding, uuid, serialFromDeviceId(reading.deviceId))) {
      return;
    }
    this.#bindEnergy(binding, uuidSeed(reading.deviceId), serialFromDeviceId(reading.deviceId), reading.state);
    binding.handler?.update(reading);
    this.#updateEnergy(binding, reading);
    this.#pruneWhenAllDiscovered();
  }

  /** HAP and Matter commands share one controller and one display: both outlets hold the requested value. */
  #display(binding: Binding): OutletDisplay {
    return {
      holdOutletOn: (on) => {
        binding.handler?.holdOutletOn(on);
        this.#outlet(binding)?.holdOutletOn();
      },
      releaseOutletOn: (pushCached) => {
        binding.handler?.releaseOutletOn(pushCached);
        this.#outlet(binding)?.releaseOutletOn(pushCached);
      },
    };
  }

  #outlet(binding: Binding): ChargerOutlet | undefined {
    const charger = binding.energy?.charger;
    return charger instanceof ChargerOutlet ? charger : undefined;
  }

  #hapControl(binding: Binding): ChargeControl | undefined {
    const controller = binding.controller;
    return controller === undefined || !binding.charger.enableControl ? undefined : {
      requestOn: (on, _display, name) => controller.requestOn(on, this.#display(binding), { origin: 'HomeKit', control: name }),
    };
  }

  /**
   * Lock and Charge now of the HAP accessory, each only when its option is on. HAP and Matter commands share the
   * controller and the display of each tile (see #tileDisplay).
   */
  #tileControls(binding: Binding): Pick<ChargerAccessoryOptions, 'lock' | 'chargeNow'> {
    const controller = binding.controller;
    if (controller === undefined) {
      return {};
    }
    return {
      ...(binding.charger.enableLockControl ? {
        lock: { request: (locked, name) => controller.requestLock(locked, this.#tileDisplay(binding, 'lock'), { origin: 'HomeKit', control: name }) },
      } : {}),
      ...(binding.charger.enableScheduleControl ? {
        chargeNow: { request: (on, name) => controller.requestChargeNow(on, this.#tileDisplay(binding, 'chargeNow'), { origin: 'HomeKit', control: name }) },
      } : {}),
    };
  }

  /** The display of a lock or Charge now command: the HAP tile (and the Matter one, when there is one). */
  #tileDisplay(binding: Binding, tile: 'lock' | 'chargeNow'): CommandDisplay {
    const hap = () => (tile === 'lock' ? binding.handler?.lockDisplay : binding.handler?.chargeNowDisplay);
    const matter = () => (tile === 'lock' ? binding.energy?.lock?.display : binding.energy?.chargeNow?.display);
    return {
      hold: (on) => {
        hap()?.hold(on);
        matter()?.hold(on);
      },
      release: (pushCached) => {
        hap()?.release(pushCached);
        matter()?.release(pushCached);
      },
    };
  }

  #onPollFailure(binding: Binding): void {
    const energy = binding.energy;
    if (energy !== undefined && !binding.poller.isFresh()) {
      energy.integrator.interrupt();
      energy.houseIntegrator.interrupt();
      energy.smoother.reset();
      energy.charger.setUnavailable();
      energy.house?.setUnavailable();
      energy.lock?.setUnavailable();
      energy.chargeNow?.setUnavailable();
    }
  }

  /**
   * Creates the Matter accessories of an identified charger (enableEnergy, Matter enabled): the charger (the outlet
   * with enableControl, otherwise the sensor) and the house sensor with enableHousePower.
   */
  #bindEnergy(binding: Binding, deviceUuidSeed: string, serial: string, state: RealTimeReading['state']): void {
    const firmware = state.firmwareVersion;
    const matter = this.#matter;
    const store = this.#energyStore;
    if (matter === undefined || store === undefined || !binding.charger.enableEnergy || binding.energy !== undefined) {
      return;
    }
    const chargerName = binding.charger.name;
    const uuidOf = (suffix: string) => matter.uuid.generate(deviceUuidSeed + suffix);
    // A cached accessory keeps the name it has (also in Homebridge's cache, which takes the registered one); the
    // language only names the accessories created now. UUIDs never depend on a name.
    const nameOf = (suffix: string, name: string) => this.#matterCache.get(uuidOf(suffix))?.displayName ?? name;
    const sensor = (suffix: string, name: string, serialSuffix: string) => new EnergySensor({
      matter, uuid: uuidOf(suffix), displayName: nameOf(suffix, name), serial, serialSuffix, chargerName, firmware, log: this.log, now: this.#now,
    });
    const controller = binding.charger.enableControl ? binding.controller : undefined;
    const outletName = nameOf(CHARGER_OUTLET_UUID_SUFFIX, this.#names.charger);
    const matterSource: CommandSource = Object.freeze({ origin: 'Matter', control: outletName });
    const charger = controller === undefined ? sensor(CHARGER_UUID_SUFFIX, this.#names.charger, 'charger') : new ChargerOutlet({
      matter,
      uuid: uuidOf(CHARGER_OUTLET_UUID_SUFFIX),
      displayName: outletName,
      serial,
      chargerName,
      firmware,
      control: {
        requestOn: (on) => controller.requestOn(on, this.#display(binding), matterSource),
        cachedPaused: () => binding.poller.lastReading?.state.paused,
      },
      log: this.log,
      trace: { log: this.log, name: chargerName, origin: 'Matter' },
      now: this.#now,
      defer: this.#deps.defer,
    });
    // Lock and Charge now (ADR 0004): same controller and displays as their HAP tiles
    const tileOptions = (kind: 'lock' | 'chargeNow'): CommandTileOptions => {
      const suffix = kind === 'lock' ? LOCK_UUID_SUFFIX : CHARGE_NOW_UUID_SUFFIX;
      const displayName = nameOf(suffix, kind === 'lock' ? this.#names.lock : this.#names.chargeNow);
      const source: CommandSource = Object.freeze({ origin: 'Matter', control: displayName });
      const tileController = binding.controller;
      const options = {
        matter, uuid: uuidOf(suffix), displayName, serial, chargerName, firmware, log: this.log, now: this.#now, defer: this.#deps.defer,
        trace: { log: this.log, name: chargerName, origin: 'Matter' as const },
        command: kind === 'lock' ? {
          request: (locked: boolean) => (tileController === undefined ? Promise.reject(new ControlRefusedError('NOT_ENABLED'))
            : tileController.requestLock(locked, this.#tileDisplay(binding, 'lock'), source)),
          cached: () => binding.poller.lastReading?.state.disabled,
        } : {
          request: (on: boolean) => (tileController === undefined ? Promise.reject(new ControlRefusedError('NOT_ENABLED'))
            : tileController.requestChargeNow(on, this.#tileDisplay(binding, 'chargeNow'), source)),
          cached: () => chargeNowValue(binding.poller.lastReading?.state.timerEnabled),
        },
      };
      return options;
    };
    const lock = binding.charger.enableLockControl ? new ChargerLock(tileOptions('lock')) : undefined;
    const chargeNow = binding.charger.enableScheduleControl ? new ChargeNowOutlet(tileOptions('chargeNow')) : undefined;
    const houseEnabled = binding.charger.enableHousePower;
    const saved = store.get(serial);
    // Not staleAfterMs: power is not integrated over a gap longer than 3 intervals, even while the tiles still show values
    const maxGapMs = 3 * this.#intervalMs;
    // Accessories of this charger that the current options do not use: removed, after their energy is read
    const houseName = nameOf(HOUSE_UUID_SUFFIX, this.#names.house);
    const unused: RetiredAccessory[] = controller === undefined
      ? [{ suffix: CHARGER_OUTLET_UUID_SUFFIX, name: outletName, total: 'chargeWh',
        reason: `replaced by the sensor "${charger.displayName}", enableControl is off` }]
      : [{ suffix: CHARGER_UUID_SUFFIX, name: nameOf(CHARGER_UUID_SUFFIX, this.#names.charger), total: 'chargeWh',
        reason: `replaced by the outlet "${charger.displayName}", enableControl is on` }];
    if (!houseEnabled) {
      unused.push({ suffix: HOUSE_UUID_SUFFIX, name: houseName, total: 'houseWh', reason: 'enableHousePower is off' });
    }
    if (lock === undefined) {
      unused.push({ suffix: LOCK_UUID_SUFFIX, name: nameOf(LOCK_UUID_SUFFIX, this.#names.lock), total: undefined, reason: 'enableLockControl is off' });
    }
    if (chargeNow === undefined) {
      unused.push({ suffix: CHARGE_NOW_UUID_SUFFIX, name: nameOf(CHARGE_NOW_UUID_SUFFIX, this.#names.chargeNow), total: undefined,
        reason: 'enableScheduleControl is off' });
    }
    // Names in the logs: the cached accessory's own name when there is one
    const retired: Retired[] = [
      ...LEGACY_ACCESSORIES.map((entry) => ({ ...entry, name: nameOf(entry.suffix, entry.name), uuid: uuidOf(entry.suffix), legacy: true })),
      ...unused.map((entry) => ({ ...entry, uuid: uuidOf(entry.suffix), legacy: false })),
    ];
    const energy: EnergyBinding = {
      key: serial,
      charger,
      integrator: new EnergyIntegrator({ maxGapMs, initialWh: saved?.chargeWh }),
      house: houseEnabled ? sensor(HOUSE_UUID_SUFFIX, this.#names.house, 'house') : undefined,
      lock,
      chargeNow,
      houseIntegrator: new EnergyIntegrator({ maxGapMs, initialWh: saved?.houseWh }),
      smoother: new HouseSmoother(),
      retired,
      ready: Promise.resolve(),
      session: undefined,
      delivering: false,
      seen: false,
      staleTimer: undefined,
    };
    binding.energy = energy;
    if (energy.house !== undefined && hasClampError(state)) {
      // Clamp meter error at the very first reading: registered without any power value, then unreachable
      energy.house.setUnavailable('clamp meter error');
    }
    // Chosen now: the removal of the replaced accessories (same tick) waits for `ready`, but empties the cache map
    const cachedRetired = retired.filter((entry) => this.#matterCache.has(entry.uuid));
    energy.ready = this.#registerEnergy(matter, chargerName, energy, cachedRetired);
  }

  async #registerEnergy(matter: MatterLike, chargerName: string, energy: EnergyBinding, cachedRetired: Retired[]): Promise<void> {
    // Replaced accessories: the counter never goes back, and houseWh is kept even when the house sensor is off
    let read = false;
    for (const entry of cachedRetired) {
      if (entry.total === undefined) {
        continue;
      }
      read = true;
      const integrator = entry.total === 'chargeWh' ? energy.integrator : energy.houseIntegrator;
      const cachedWh = await this.#cachedEnergyWh(matter, entry.uuid);
      if (cachedWh !== undefined) {
        integrator.raiseTo(cachedWh);
      }
      this.#saveTotals(energy);
      const kWh = (integrator.totalWh / 1000).toFixed(3);
      const target = entry.total === 'chargeWh' ? energy.charger : energy.house;
      this.log.info(`${chargerName}: the Matter accessory "${entry.name}" is removed (${entry.reason}); its energy total (${kWh} kWh) `
        + (target === undefined ? 'is kept for the house sensor (enableHousePower)' : `carries over to "${target.displayName}"`));
    }
    if (read) {
      // Written before the old accessories are removed: their cached total is then gone
      this.#energyStore?.flush(true);
    }
    const entries: [BridgedAccessory, EnergyIntegrator | undefined][] = [[energy.charger, energy.integrator]];
    if (energy.house !== undefined) {
      entries.push([energy.house, energy.houseIntegrator]);
    }
    for (const tile of [energy.lock, energy.chargeNow]) {
      if (tile !== undefined) {
        entries.push([tile, undefined]);
      }
    }
    await Promise.all(entries.map(([accessory, integrator]) => this.#registerOne(matter, chargerName, accessory, integrator).catch((error: unknown) => {
      this.log.warn(`${chargerName}: Matter accessory "${accessory.displayName}" could not be registered (${describeError(error)})`);
    })));
  }

  /** Energy total (Wh) in Homebridge's cached Matter state of an accessory, if any. */
  async #cachedEnergyWh(matter: MatterLike, uuid: string): Promise<number | undefined> {
    try {
      const state = await matter.getAccessoryState(uuid, 'electricalEnergyMeasurement');
      const value = state?.cumulativeEnergyImported?.energy;
      return typeof value === 'number' && Number.isFinite(value) ? value / 1000 : undefined;
    } catch {
      return undefined;
    }
  }

  /** `integrator`: the energy total of a measuring accessory; undefined for the lock and Charge now tiles */
  async #registerOne(matter: MatterLike, chargerName: string, accessory: BridgedAccessory, integrator: EnergyIntegrator | undefined): Promise<void> {
    const cached = this.#matterCache.has(accessory.uuid);
    // Registered on every start, cached or not: handlers are not cached by Homebridge
    await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory.definition()]);
    if (cached && integrator !== undefined) {
      // The counter never goes back: keep the larger of the saved file and Homebridge's cached state
      const cachedWh = await this.#cachedEnergyWh(matter, accessory.uuid);
      if (cachedWh !== undefined) {
        integrator.raiseTo(cachedWh);
      }
    }
    if (integrator !== undefined) {
      accessory.raiseEnergyWh(integrator.totalWh);
    }
    accessory.markRegistered();
    this.log.info(`${chargerName}: Matter accessory "${accessory.displayName}" ${cached ? 'restored from cache' : 'created'}`);
  }

  #saveTotals(energy: EnergyBinding): void {
    this.#energyStore?.set(energy.key, { chargeWh: energy.integrator.totalWh, houseWh: energy.houseIntegrator.totalWh });
  }

  #updateEnergy(binding: Binding, reading: RealTimeReading): void {
    const energy = binding.energy;
    if (energy === undefined) {
      return;
    }
    const { state } = reading;
    const { integrator, houseIntegrator } = energy;
    const now = this.#now();
    integrator.add(now, displayedChargePowerW(state));
    // House sensor (enableHousePower): the same reading, no extra request. Off: houseWh is not fed, only kept
    // Clamp meter error (SlaveError not 0): HousePower cannot be trusted; no house value and no house energy until it
    // is back to 0, then a new reference (the interval before the error reading is not integrated either)
    const clampError = energy.house !== undefined && hasClampError(state);
    let houseW: number | undefined;
    if (clampError) {
      houseIntegrator.interrupt();
      energy.smoother.reset();
    } else if (energy.house !== undefined) {
      houseW = energy.smoother.next({
        at: now, paused: state.paused, chargeState: state.chargeState, chargePowerW: state.chargePowerW, houseW: housePowerW(state),
      });
      houseIntegrator.add(now, houseW);
    }
    this.#saveTotals(energy);

    this.#trackSession(binding.charger.name, energy, state);
    this.#energyStore?.flush();
    if (energy.charger instanceof ChargerOutlet) {
      energy.charger.update(outletOnValue(state.paused), matterPowerValues(state), integrator.totalWh);
    } else {
      energy.charger.update(matterPowerValues(state), integrator.totalWh);
    }
    if (clampError) {
      energy.house?.setUnavailable('clamp meter error');
    } else {
      energy.house?.update(matterHouseValues(houseW), houseIntegrator.totalWh);
    }
    // Follow the value read, also when the V2C app or the charger's button changes it
    energy.lock?.update(state.disabled);
    energy.chargeNow?.update(chargeNowValue(state.timerEnabled));
    this.#armStaleTimer(binding, energy);
  }

  /**
   * Session from plug-in to unplug (pauses included), compared at its end with the last ChargeEnergy seen
   * during it (the charger may reset ChargeEnergy when unplugged: the value of the unplug reading is not used).
   * Totals are saved (forced) when delivery stops and when the vehicle is unplugged.
   */
  #trackSession(name: string, energy: EnergyBinding, state: RealTimeReading['state']): void {
    const { integrator } = energy;
    const plugged = state.chargeState !== ChargeState.Waiting && state.chargeState !== ChargeState.Unknown;
    const first = !energy.seen;
    energy.seen = true;
    if (plugged && energy.session === undefined) {
      energy.session = { startWh: integrator.totalWh, lastChargeEnergyKWh: undefined, partial: first };
    }
    if (energy.session !== undefined && plugged && state.chargeEnergyKWh !== undefined) {
      energy.session.lastChargeEnergyKWh = state.chargeEnergyKWh;
    }
    const delivering = state.chargeState === ChargeState.Charging && state.paused !== true;
    const stoppedDelivering = energy.delivering && !delivering;
    energy.delivering = delivering;
    if (state.chargeState === ChargeState.Waiting && energy.session !== undefined) {
      const { startWh, lastChargeEnergyKWh, partial } = energy.session;
      energy.session = undefined;
      this.log.debug(`${name}: charging session ended (vehicle unplugged): ${((integrator.totalWh - startWh) / 1000).toFixed(3)} kWh `
        + `integrated${partial ? ' since the plugin started' : ''}, last ChargeEnergy `
        + `${lastChargeEnergyKWh === undefined ? 'unknown' : `${lastChargeEnergyKWh} kWh`}`);
      this.#energyStore?.flush(true);
    } else if (stoppedDelivering) {
      this.#energyStore?.flush(true);
    }
  }

  /**
   * Publishes "no measurement" and "unreachable" as soon as the last reading is stale (staleAfterMs, the same
   * threshold as the HomeKit tiles), not only at the next failed read, which may still be in flight then.
   */
  #armStaleTimer(binding: Binding, energy: EnergyBinding): void {
    const scheduler = this.#scheduler;
    if (energy.staleTimer !== undefined) {
      scheduler.clearTimeout(energy.staleTimer);
    }
    energy.staleTimer = scheduler.setTimeout(() => {
      energy.staleTimer = undefined;
      this.#onPollFailure(binding);
    }, staleAfterMs(this.#intervalMs) + 1);
  }

  /** Binds the configured charger to the accessory of its UUID, creating it if needed. */
  #bind(binding: Binding, uuid: string, serial: string): boolean {
    const { charger } = binding;
    const twin = this.#bindings.find((other) => other !== binding && other.uuid === uuid);
    if (twin !== undefined) {
      this.log.warn(`${charger.name}: same charger as "${twin.charger.name}"; this entry is ignored`);
      binding.ignored = true;
      binding.handler = undefined;
      binding.poller.stop();
      return false;
    }

    let accessory = this.accessories.get(uuid);
    if (accessory === undefined) {
      accessory = new this.api.platformAccessory(charger.name, uuid, this.api.hap.Categories.SENSOR);
      accessory.context = { host: charger.host, name: charger.name, serial } satisfies ChargerContext;
      binding.handler = this.#attach(accessory, binding, serial);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.set(uuid, accessory);
      this.log.info(`${charger.name}: accessory created`);
    } else {
      if (binding.handler?.accessory !== accessory) {
        if (binding.handler !== undefined) {
          this.log.info(`${charger.name}: the cached accessory "${binding.handler.accessory.displayName}" belongs to another charger`);
        }
        binding.handler = this.#attach(accessory, binding, serial);
        this.log.info(`${charger.name}: accessory restored from cache`);
      }
      const context = this.#context(accessory);
      if (context.host !== charger.host || context.name !== charger.name || context.serial !== serial) {
        accessory.context = { ...context, host: charger.host, name: charger.name, serial } satisfies ChargerContext;
        this.api.updatePlatformAccessories([accessory]);
      }
    }
    binding.uuid = uuid;
    return true;
  }

  /**
   * Removes the Matter accessories of this platform matching no current accessory (charger removed, enableEnergy
   * off, other charger type, house sensor off, accessory of an earlier version), after the replaced energy totals
   * have been read.
   */
  #pruneMatter(active: Binding[]): void {
    const matter = this.#matter;
    if (matter === undefined) {
      return;
    }
    const energies = active.flatMap((binding) => (binding.energy === undefined ? [] : [binding.energy]));
    const kept = new Set(energies.flatMap((energy) => [energy.charger, energy.house, energy.lock, energy.chargeNow]
      .flatMap((accessory) => (accessory === undefined ? [] : [accessory.uuid]))));
    const replaced = new Map(energies.flatMap((energy) => energy.retired.map((entry) => [entry.uuid, entry] as const)));
    const stale = [...this.#matterCache.values()].filter((accessory) => !kept.has(accessory.UUID));
    if (stale.length === 0) {
      return;
    }
    for (const accessory of stale) {
      this.#matterCache.delete(accessory.UUID);
    }
    Promise.all(energies.map((energy) => energy.ready))
      .then(() => matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale))
      .then(() => {
        for (const accessory of stale) {
          const entry = replaced.get(accessory.UUID);
          this.log.info(`Matter accessory "${accessory.displayName}" removed: `
            + (entry === undefined ? 'no current energy accessory matches it'
              : `${entry.reason}${entry.legacy ? ' (see the README, "Migration from 0.1, 0.2 or 0.3")' : ''}`));
        }
      })
      .catch((error: unknown) => this.log.warn(`Matter accessories could not be removed (${describeError(error)})`));
  }

  /** Removes cached accessories only when every configured charger has been read at least once. */
  #pruneWhenAllDiscovered(): void {
    if (this.#pruned) {
      return;
    }
    const active = this.#bindings.filter((binding) => !binding.ignored);
    if (active.length === 0 || active.some((binding) => binding.uuid === undefined)) {
      return;
    }
    this.#pruned = true;
    this.#pruneMatter(active);
    const discovered = new Set(active.map((binding) => binding.uuid));
    const stale = [...this.accessories.values()].filter((accessory) => !discovered.has(accessory.UUID));
    if (stale.length === 0) {
      return;
    }
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    for (const accessory of stale) {
      this.accessories.delete(accessory.UUID);
      this.log.info(`Accessory "${accessory.displayName}" removed: it matches none of the configured chargers`);
    }
  }
}
