import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_LANGUAGE, LANGUAGES, NAMES, isLanguage, namesFor } from '../../src/i18n.js';

describe('i18n: names of the accessories and services', () => {
  it('en by default; en, fr and es only', () => {
    assert.equal(DEFAULT_LANGUAGE, 'en');
    assert.deepEqual([...LANGUAGES], ['en', 'fr', 'es']);
    assert.deepEqual(Object.keys(NAMES), [...LANGUAGES]);
    for (const value of ['en', 'fr', 'es']) {
      assert.equal(isLanguage(value), true, value);
    }
    for (const value of ['EN', 'de', '', undefined, 1, null]) {
      assert.equal(isLanguage(value), false, String(value));
    }
  });

  it('every language names every role, with a usable HomeKit and Matter name', () => {
    const keys = Object.keys(NAMES.en).sort();
    assert.deepEqual(keys, ['chargeNow', 'charger', 'charging', 'control', 'house', 'lock', 'plugged', 'schedule']);
    for (const language of LANGUAGES) {
      const names = namesFor(language);
      assert.deepEqual(Object.keys(names).sort(), keys, language);
      for (const [key, name] of Object.entries(names)) {
        // HomeKit: starts and ends with a letter or digit; Matter nodeLabel: at most 32 characters
        assert.match(name, /^[\p{L}\p{N}][\p{L}\p{N} ']*[\p{L}\p{N}]$/u, `${language}.${key}`);
        assert.ok(name.length <= 32, `${language}.${key}`);
      }
      assert.equal(new Set(Object.values(names)).size, keys.length, `${language}: distinct names`);
    }
  });

  it('the agreed names', () => {
    assert.deepEqual(NAMES.en, {
      plugged: 'Vehicle plugged in', charging: 'Charging', control: 'Charging allowed', schedule: 'Charging scheduled', lock: 'Charger lock',
      chargeNow: 'Charge now', charger: 'Charger', house: 'House',
    });
    assert.deepEqual(NAMES.fr, {
      plugged: 'Véhicule branché', charging: 'Recharge en cours', control: 'Recharge autorisée', schedule: 'Recharge programmée',
      lock: 'Verrou de la borne', chargeNow: 'Charge immédiate', charger: 'Borne', house: 'Maison',
    });
    assert.deepEqual(NAMES.es, {
      plugged: 'Vehículo conectado', charging: 'Cargando', control: 'Carga permitida', schedule: 'Carga programada', lock: 'Bloqueo del cargador',
      chargeNow: 'Cargar ahora', charger: 'Cargador', house: 'Casa',
    });
    assert.ok(Object.isFrozen(NAMES) && Object.isFrozen(NAMES.fr));
  });
});
