# ADR 0001: Local HTTP as the transport to the Trydan

- Status: **Accepted**
- Date: 2026-11-22

## Context

The plugin must read the state of a V2C Trydan charger (and later change a few settings). Three transports exist:

- **V2C Cloud API** (`https://v2c.cloud/kong/v2c_service`): API key, 1,000 calls per day per user (errors included),
  values as strings, a `reported` shadow that is not refreshed in real time.
- **Local HTTP API** of the charger, documented in the V2C sheet "Datamanager Modbus TCP & RTU", tab HTTP, linked
  from <https://v2charge.com/fr/support/integrations-api-mcp/>: `GET http://<charger-ip>/RealTimeData` (firmware
  2.1.16 or later) returns a JSON object; `GET http://<charger-ip>/write/<KeyWord>=<Value>` writes a setting. A real
  read answered in about 0.2 s with numeric values.
- **Modbus TCP**, documented in the same sheet.

## Decision

- **Local HTTP is the transport**: the plugin polls `GET http://<charger-ip>/RealTimeData`.
- The **cloud API is kept as a possible future option**, not implemented.
- **Modbus TCP is set aside**.

## Alternatives considered

- **Cloud API**: daily quota, an API key to protect, dependency on Internet and on the V2C cloud, values as strings,
  undocumented state codes, no real-time source.
- **Modbus TCP**: needs a binary protocol client (hand-written or a runtime dependency), and may conflict with other
  Modbus clients of the charger (energy manager, inverter integration).

## Consequences

- **No API key**: the user enters the charger address; a DHCP reservation is recommended.
- **Local polling**, every 10 s by default (5 to 300 s).
- **Writes are GET requests** (`/write/<KeyWord>=<Value>`): any URL fetch can change the charger. Therefore the client
  has **one single write function**, with an allowlist of keywords and value ranges, never called by polling, and
  tested so that no `/write/` URL can be built any other way ([ADR 0002](0002-write-policy.md)). `GET /read/` is not
  detailed in the sheet and is not used.
- No authentication and no TLS on the local API: anyone on the local network can read and write. The plugin does not
  add risk, but must never expose the charger beyond the local network.
- Homebridge and the charger **must be on the same local network**.
