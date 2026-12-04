// Names of the accessories and services the plugin creates, per language (option "language", English by default).
// Logs stay in English. A name only applies when the plugin creates an accessory or a service: a cached one keeps
// the name it already has (the Home app is never renamed by a change of language), and UUIDs never depend on a name.

export const LANGUAGES = ['en', 'fr', 'es'] as const;
export type Language = (typeof LANGUAGES)[number];
export const DEFAULT_LANGUAGE: Language = 'en';

export interface Names {
  /** HomeKit OccupancySensor: a vehicle is plugged in */
  plugged: string;
  /** HomeKit OccupancySensor: power is actually delivered */
  charging: string;
  /** HomeKit Outlet (enableControl): on = charging allowed, off = paused */
  control: string;
  /** HomeKit OccupancySensor (showSchedule): the charger's schedule (Timer) is enabled */
  schedule: string;
  /** HomeKit LockMechanism and Matter DoorLock (enableLockControl): the charger's Locked setting */
  lock: string;
  /** HomeKit Switch and Matter outlet (enableScheduleControl): on = Timer 0, the charger charges without waiting for the schedule */
  chargeNow: string;
  /** Matter accessory of the charge (outlet with enableControl, sensor otherwise) */
  charger: string;
  /** Matter sensor of the house without the car (enableHousePower) */
  house: string;
}

/** Every language must define every name (checked by the compiler and by a test). */
export const NAMES: Readonly<Record<Language, Readonly<Names>>> = Object.freeze({
  en: Object.freeze({
    plugged: 'Vehicle plugged in', charging: 'Charging', control: 'Charging allowed', schedule: 'Charging scheduled',
    lock: 'Charger lock', chargeNow: 'Charge now', charger: 'Charger', house: 'House',
  }),
  fr: Object.freeze({
    plugged: 'Véhicule branché', charging: 'Recharge en cours', control: 'Recharge autorisée', schedule: 'Recharge programmée',
    lock: 'Verrou de la borne', chargeNow: 'Charge immédiate', charger: 'Borne', house: 'Maison',
  }),
  es: Object.freeze({
    plugged: 'Vehículo conectado', charging: 'Cargando', control: 'Carga permitida', schedule: 'Carga programada',
    lock: 'Bloqueo del cargador', chargeNow: 'Cargar ahora', charger: 'Cargador', house: 'Casa',
  }),
} satisfies Record<Language, Names>);

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

export function namesFor(language: Language): Readonly<Names> {
  return NAMES[language];
}
