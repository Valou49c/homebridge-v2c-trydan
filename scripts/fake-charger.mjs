#!/usr/bin/env node
// Fake V2C Trydan on 127.0.0.1 for a development Homebridge instance. See scripts/README.md.
// Listens on 127.0.0.1 only, never sends any request. Ctrl+C to stop.
import { FAKE_CHARGER_USAGE, LISTEN_HOST, parseArgs, startFakeCharger } from './lib/fake-charger.mjs';

const args = parseArgs(process.argv.slice(2));
if (typeof args === 'string') {
  process.stderr.write(`Error: ${args}\n${FAKE_CHARGER_USAGE}\n`);
  process.exit(2);
}
const { port } = await startFakeCharger({
  port: args.port,
  scenario: args.scenario,
  log: (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`),
});
process.stdout.write(`Fake charger (${args.scenario}) on http://${LISTEN_HOST}:${port}/RealTimeData; plugin host "${LISTEN_HOST}:${port}"\n`);
