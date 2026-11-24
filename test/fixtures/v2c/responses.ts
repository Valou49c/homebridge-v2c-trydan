// Anonymized responses of the charger's local HTTP API (GET /RealTimeData).
// Bodies live in local/*.json; see docs/v2c-api-observations.md.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Local HTTP API of the charger (ADR 0001). Only GET /RealTimeData is ever read. */
export interface LocalResponseFixture {
  path: '/RealTimeData';
  method: 'GET';
  status: number;
  /** null: no Content-Type header observed; undefined: not recorded */
  contentType?: string | null;
  bodyFile: string;
  /**
   * 'capture' (default): anonymized raw capture. 'derived': NOT a raw capture; values observed during the
   * real write test (firmware 2.5.2), transcribed from the normalized output of the scripts
   * into RealTimeData keys, on top of realtime.charging.json (whose anonymization tokens ID/SSID/IP and
   * unlisted fields ChargeMode, PauseDynamic, ContractedPower are kept).
   */
  source?: 'capture' | 'derived';
}

export const LOCAL_RESPONSES = {
  // Firmware 2.5.1, vehicle disconnected, numeric values; Content-Type not recorded yet
  realtimeDisconnected: { path: '/RealTimeData', method: 'GET', status: 200, bodyFile: 'local/realtime.disconnected.json' },
  // Vehicle connected, schedule active (Timer 1) and out of range: not charging (ChargeState 1)
  realtimeConnected: {
    path: '/RealTimeData', method: 'GET', status: 200, contentType: 'application/json', bodyFile: 'local/realtime.connected.json',
  },
  // Charging (ChargeState 2), single-phase
  realtimeCharging: {
    path: '/RealTimeData', method: 'GET', status: 200, contentType: 'application/json', bodyFile: 'local/realtime.charging.json',
  },
  // DERIVED (not a raw capture): read 15 s after Paused=1. State C, paused, 0 W, setpoint 0 A
  realtimePaused: { path: '/RealTimeData', method: 'GET', status: 200, bodyFile: 'local/realtime.paused.json', source: 'derived' },
  // DERIVED (not a raw capture): immediate read-back after Paused=0. State C, not paused, setpoint 32 A, still 0 W
  realtimeResumedRamping: { path: '/RealTimeData', method: 'GET', status: 200, bodyFile: 'local/realtime.resumed-ramping.json', source: 'derived' },
} as const satisfies Record<string, LocalResponseFixture>;

/**
 * Directory of the fixture files. Tests run from .test-dist/test/fixtures/v2c/, so the
 * JSON files are resolved back in the source tree (tsc does not copy them).
 */
export const FIXTURES_DIR = fileURLToPath(new URL('../../../../test/fixtures/v2c/', import.meta.url));

/** Raw body text of a fixture ('' for an empty body). */
export function fixtureBody(fixture: LocalResponseFixture): string {
  return readFileSync(FIXTURES_DIR + fixture.bodyFile, 'utf8');
}
