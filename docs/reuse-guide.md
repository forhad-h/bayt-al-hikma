# Reuse guide

Status: 2027-01-02, package version 0.28.1 (0.28.1 gives the server new session
ticket keys on each reload, so a session from before the change can't resume on the
old certificate; `keepSessions` keeps them; 0.28.0 added `/tls-reload`:
`watchTlsFiles` and `keepServerTlsCurrent` give a running TLS server a new key,
certificate or CA when the files change (a Kubernetes Secret updated in place),
for new connections, without a restart, from Ibn Majid; 0.27.0 fixes `copySchemas` for a
schema the target already holds under another subject: it imports it by version
alone, which keeps the id it has, where Redpanda refused the id again as an
overwrite, from Ibn Majid; 0.26.0 fixed `registerInBlock` for a
schema the registry already holds under another subject: it now gets the id the
registry gives it there, where Redpanda refused the block's next id, and
`idHeldElsewhere` finds that id, from Ibn Majid; 0.25.0 added `/produce` with
`CoalescingSender`: group commit for a producer that sends one request at a time,
so HTTP requests publishing at once wait for at most two sends instead of queueing
behind each other, from Ibn Majid; 0.24.0 added `settleSubject`,
`mergeHistories` and `copySchemas`' `settle` option to `/schema-registry`: two
regions cut off from each other that registered different versions of one subject
end with the same history, every schema keeping its id, from Ibn Majid; 0.23.0 added `registerInBlock` and
`idBlock` to `/schema-registry`: each region registers schemas with ids from its own
block, so any region can take over registering when the preferred one is gone,
from Ibn Majid; 0.22.0 added `mergeFieldVersions`,
`newestVersion` and `changedFields` to `/failover`: last writer wins field by
field, so changes to different fields made in two regions at once both survive,
from Ibn Majid; 0.21.0 added `copySchemas` and
`lookup` to `/schema-registry`: one region's registry copied into the others with
the same schema ids, from Ibn Majid; 0.20.0 added `compareVersions` and
`supersedes` to `/failover`, last-writer-wins for records every region may
change, from Ibn Majid; 0.19.0 added `OtlpLogStream` to
`/telemetry-node`: a service's pino log lines shipped to the Collector as OTLP/HTTP
JSON beside stdout, no logs SDK, so alerts can watch application logs, from Ibn
Majid; 0.18.0 added `SocketAuth` to `/auth`:
sign-in on a WebSocket feed by a token in the first message, renewed before it
expires, with `off`, `optional` and `required` modes, from Ibn Majid's live map;
0.17.0 made `/geo` and `/geofence` read
polygons across the antimeridian: `polygonCrossesAntimeridian`, `unwrapPolygon`,
`normalizePolygon`, and point-in-polygon and coverings that hold on both sides of 180°,
from Ibn Majid; 0.16.0 added `/auth-browser`, the browser
side of sign-in from Nizam al-Mulk's AuthProvider without React, first used by Ibn
Majid's map; 0.15.0 added `/auth`, OIDC access token
checks moved from Nizam al-Mulk's operator sign-in and made general, first used by Ibn
Majid's query API; 0.14.0 added `infra/observability/alerts.mjs`,
an OpenObserve alert importer with a webhook receiver for development, from Ibn Majid;
0.13.0 added `/failover`, health-checked
regional endpoints and MirrorMaker 2 configuration for active-active Kafka; 0.12.0 added
`infra/observability/dashboards.mjs`, al-Idrisi's OpenObserve dashboard importer; 0.11.0 shipped `infra/observability/`, the shared
Collector + OpenObserve stack from al-Idrisi Plan 07, for platforms to include, and adds W3C trace context helpers to `/telemetry` for carrying a trace across Kafka; 0.10.0 added `/crdt`, offline sync
for Automerge documents with an order-independence replay; 0.9.0 added `/audit`, a hash-chained
audit log; 0.8.0 added `/outbox`, a transactional
outbox relay with crash recovery; 0.7.0 added `/signing`, Ed25519
signatures on position events; 0.6.0 added lazy metric instruments
to `/telemetry`, safe to declare before the SDK starts; 0.5.0 added telemetry,
`/telemetry` and `/telemetry-node`; 0.4.0 added the USGS earthquake feed, `/usgs`; 0.3.0 added the geofence evaluator, `/geofence`; 0.2.0 added position event v2 in Protobuf and the schema registry
client; nothing earlier changed). First written on 2026-12-19 after reading every
platform's `main` and build roadmap on that date.

The five platforms were started standalone, so each began to build the same
foundations. This guide says what is shared now, how each platform takes it, and
which plans in each roadmap should reuse instead of rebuild.

## Rules for all five builds

1. **Look here first.** Before a plan adds a general-purpose module (a feed
   client, geometry, a wire format, an auth or classification helper, map
   formatting), check this repo. If it is here, import it. If it would be useful
   to a second platform, add it here first (one small PR with tests), then use it.
2. **One wire format for positions.** Anything that moves tracks between
   services or platforms uses position event v1
   (`spec/position-event.v1.schema.json`). Keep app-specific database rows as
   they are; map to and from the event at the edges. On Kafka/Redpanda, the
   compact encoding is position event v2 (`spec/position-event.v2.proto`, the
   same fields in Protobuf): register it under `<topic>-value` with BACKWARD
   compatibility and frame messages in the registry wire format, both with
   `bayt-al-hikma/schema-registry`. Consumers that may see either encoding
   check `isFramed(bytes)`: framed bytes are v2, anything else is v1 JSON.
3. **One classification vocabulary.** Codes are `UNCLASSIFIED`, `CUI`,
   `CONFIDENTIAL`, `SECRET`, `TOP_SECRET`; read old spellings through
   `normalizeClassification` (or the aliases in `spec/classification-levels.json`).
4. **Changes here are additive within a minor version.** A breaking change bumps
   the major version and lists the migration in the release notes; platforms pin
   an exact version and upgrade on their own schedule.

## How to install

TypeScript platforms depend on the release tarball by URL, pinned to a version:

```jsonc
// package.json
"dependencies": {
  "bayt-al-hikma": "https://github.com/forhad-h/bayt-al-hikma/releases/download/v0.2.0/bayt-al-hikma-0.2.0.tgz"
}
```

This works the same with pnpm (al-Idrisi, Nizam) and npm (Ibn Majid), needs no
build step at install, and ships compiled JavaScript with type declarations, so it
works with NodeNext (al-Idrisi, Ibn Majid) and Bundler (Nizam) module resolution.
The download needs no token while this repository is public.

Go (Ibn al-Haytham) and Python (Ibn Sina) don't import the package. They copy or
fetch the files in `spec/` at a pinned tag and validate against them.

## What to use, per platform

### al-Idrisi (idrisi-platform, pnpm, NodeNext)

Now:

- Replace `apps/worker/src/opensky/{client,state-vector,bbox}.ts` with
  `bayt-al-hikma/opensky` and `/geo`. The shared client is the
  al-Idrisi client (same `fetchStates` result union, same 401 retry), with
  defaults for the URLs. Parse `OPENSKY_BBOX` with
  `parseBBox(text, { order: "latlon" })` and pass `toOpenSkyBox(bbox)`.
  `parseStates` now returns states, not observations: keep a small local
  `toObservation(state, resolution)` (it can call `positionTime` and
  `stateVectorRecord`). Note: the shared `toPositionEvent` drops a state with no
  `time_position` unless `fallbackToLastContact: true`; al-Idrisi's current
  rows use `last_contact`, so pass that option or decide to drop stale fixes.
- Replace `packages/h3` with `bayt-al-hikma/h3` (same functions,
  same names, plus `cellToParent`, `polygonToCells`, `polygonCovering`,
  `latLngToCellBigInt`). Keep resolution 7 for `tracks.h3_cell`.
- Change `Classification` in `packages/shared` to the shared codes (FOUO maps to CUI).

Plans to change:

- **Plan 05 (map):** take `format` (altitude, speed, heading, the altitude colour
  ramp) and `geo.deadReckon` instead of writing new helpers. Ibn Majid's
  `web/src/layers.ts` and `icons.ts` (deck.gl IconLayer, aircraft icons) are the
  reference to copy; if both maps keep the same layer code, move it here as a
  `map` entry point.
- **Plan 08 (WebSocket fan-out):** publish position event v1 on the stream, so
  Nizam (Plan 07) can consume al-Idrisi without an adapter.
- **Plans 09-10 (AISStream, FIRMS, USGS):** USGS is done (`/usgs`, 0.4.0); build
  the AISStream parser here (`/aisstream`), not in `apps/worker`, because Nizam
  Plan 06 needs it too.
- **Plan 11 (geofences):** done; the evaluator moved here in 0.3.0 as
  `/geofence` (`coveringFor`, `GeofenceIndex`). Plan 12's alert evaluator uses it.
- **Plan 13 (playback):** `geo.interpolate` and `geo.deadReckon` exist.
- **Plan 16 (auth, Cerbos, audit, classification):** Nizam already runs Keycloak
  and Cerbos; follow its realm and policy layout instead of Auth.js, use
  `classification` for redaction, and build the hash-chained audit log here so
  Nizam Plan 15 shares it.
- **Plans 06-07 (telemetry):** Plan 06 is done: `/telemetry` (api-only helpers)
  and `/telemetry-node` (SDK start) in 0.5.0. Plan 07's Collector + OpenObserve stack
  now ships here as `infra/observability/` (0.11.0) for Ibn Majid 14, Nizam 18
  and Ibn al-Haytham 14 to `include:`; al-Idrisi can switch its own copy to it. Install the SDK peers listed in `telemetry/node.ts` to use
  `/telemetry-node`. Declare metrics with `lazyCounter` / `lazyHistogram` /
  `lazyUpDownCounter`: a plain `getMeter().createCounter()` made before
  `startTelemetry` stays a no-op, because OpenTelemetry has no meter proxy.
- **Plan 15 (natural-language query):** Ibn Sina Phase 2 plans the same; agree on
  one query API before either builds.

### Ibn Majid (majid-platform, npm, NodeNext with tsx)

Now:

- Replace `services/opensky-adapter/src/{client,opensky}.ts` with
  `bayt-al-hikma/opensky`: `OpenSkyClient.fetchStatesOrThrow`
  (throws `OpenSkyRateLimitedError` with `retryAfterSeconds`),
  `statesToPositionEvents(resp, { altitude: "geo" })` (keeps Ibn Majid's current
  altitude choice), `creditsPerRequest`, `effectivePollIntervalMs`,
  `ReplaySource` (load the fixture with `readFile` and pass it in), and
  `nextPollDelayMs` in the poller.
- Replace `packages/geo` (`bbox.ts`, `h3CellBigInt`) with `/geo` and `/h3`:
  `safeParseBBox` (GeoJSON order is the default), `splitAntimeridian`,
  `bboxContains(bbox, { lat, lon })` (argument is now an object),
  `enclosingCircle`, `haversineM(a, b)` (objects), and
  `latLngToCellBigInt(lat, lon, 8)`. Pass resolution 8 explicitly: the shared
  default is 7.
- Make `packages/contracts` re-export `/contracts` (`PositionEvent` is
  `TelemetryEvent` v1, field for field). Keep the Kafka topic names local.
- `web/src/format.ts` and `motion.ts` can import `/format` and `geo.deadReckon`.

Plans to change:

- **Plan 04 (geospatial query API):** use `/h3` for k-ring and `/geo` for radius.
- **Plan 05 (Protobuf):** done in 0.2.0: `encodePositionEventV2` /
  `decodePositionEventV2` in `/contracts` and the registry client and framing in
  `/schema-registry`. Keep topic names and the producer wiring local.
- **Plan 09 (geofences):** use `/geofence` (0.3.0): `coveringFor(polygon)` to store
  a covering next to each polygon, `GeofenceIndex` to ask which geofences hold a
  point; built with al-Idrisi Plan 11.
- **Plan 14 (observability):** reuse the shared telemetry package and stack.
- **Plan 16 (multi-region):** built `/failover` (0.13.0): `EndpointPool` and
  `withFailover` for clients that move between regional gateways, and
  `mirrorMaker2Properties` / `regionalTopics` for active-active Kafka topics.
  Other platforms with regional deployments (al-Idrisi, Nizam) should start here.
- **Ingest gateway (2027-01-01):** built `/produce` (0.25.0): `CoalescingSender`
  wraps an idempotent kafkajs producer (`maxInFlightRequests: 1`). Requests that
  arrive while a send is in flight go together in the next send, so a slow
  acknowledgement no longer holds up every request queued behind it. Any platform
  whose HTTP handlers each publish to Kafka should use it (al-Idrisi's ingest).
- **Gateway certificates (2027-01-02):** built `/tls-reload` (0.28.0).
  `keepServerTlsCurrent(server, { files, initial, contextOptions })` reads the
  key, certificate and CA files every 10 s. When they change and make a usable set
  (the key matches the certificate, every CA parses), it calls
  `server.setSecureContext`: new connections get the new certificate, open ones
  keep theirs, nothing restarts. A half-written set is reported and skipped. The
  CA file can hold the old and new CA together during a CA rollover. Any platform
  that terminates TLS itself can use it.

### Nizam al-Mulk (nizam-platform, pnpm, Bundler)

Now:

- Make `packages/feeds/src/opensky.ts` a thin `TrackSource` over the shared
  `OpenSkyClient.fetchStatesOrThrow(toOpenSkyBox(bbox), { signal })` with
  credentials; keep the `Track` mapping local or map from `parseStates`. The
  poller's `nextDelay` can call `nextPollDelayMs`.
- Nizam's `BBox` is `{minLat, minLon, maxLat, maxLon}` (same fields as the shared
  one, different text order). Switch `@nizam/core` to the shared `BBox` and
  `parseBBox(text, { order: "latlon" })` so `OPENSKY_BBOX` keeps working.
- `apps/web/src/lib/aircraft.ts`: use `format` (`altitudeColorExpression()` is
  the same ramp as a MapLibre expression).
- `packages/core/src/access.ts`: use the shared classification codes (Nizam's
  already match, except `CUI` exists between UNCLASSIFIED and CONFIDENTIAL) and
  `canRead` for the clearance check.

Plans to change:

- **Plan 06 (classification, track store, AIS, USGS):** take labels and
  aggregation from `/classification`; take the USGS feed from `/usgs` (0.4.0) and
  the AISStream parser from this repo once al-Idrisi Plan 09 builds it.
- **Plan 07 (al-Idrisi integration):** `IdrisiSource` reads position event v1.
- **Plan 08 (geofences):** use `/geofence` (0.3.0), as Ibn Majid Plan 09.
- **Plan 12 (situation reports) and 16 (AI-drafted AAR):** call Ibn Sina's
  briefing API (`POST /api/briefings`) instead of building report generation.
- **Plan 15 (audit log):** shared with al-Idrisi Plan 16.
- **Plan 18 (observability):** shared telemetry stack.

### Ibn al-Haytham (haytham-platform, Go service, Next.js web)

The Go service can't import TypeScript. Reuse is by contract and by stack:

- **Plan 14 (platform observability):** use the shared OTel Collector and
  dashboards stack once al-Idrisi Plans 06-07 put it here, instead of a separate
  Prometheus/Grafana setup.
- **Plan 18 (range telemetry pipeline):** if range events ever carry a position,
  publish position event v1; validate in Go against
  `spec/position-event.v1.schema.json` (for example with
  `github.com/santhosh-tekuri/jsonschema`).
- **Identity:** Ibn al-Haytham and Nizam both run Keycloak with realm roles.
  Keep the same claim names (`realm_access.roles`, an audience mapper per
  service) so one realm can serve both later.

### Ibn Sina (ibn-sina-platform, Python)

- Read `spec/classification-levels.json` in
  `briefing/classification.py` instead of the hard-coded table (the levels,
  banners, portion marks and colours are the same; `TOP SECRET` is now the code
  `TOP_SECRET`, and `normalize` should accept both).
- **Phase 2 (NL-to-query + upstream integration):** read upstream tracks as
  position event v1, validated with `jsonschema` against the spec file.
- **Phase 3 (entity resolution):** Nizam Plan 10 plans an entity graph too; build
  it once, in Ibn Sina, and let Nizam query it.
- Ibn Sina's briefing service is the one report generator: Nizam Plans 12 and 16
  call it.

## Audit log (`/audit`, 0.9.0)

`chainAuditRecord(prevHash, record)` returns the row's `hash`; store `prev_hash`
and `hash` beside the record's fields. Serialise appends (a Postgres advisory
lock in the same transaction), and give the writing role INSERT only.
`verifyAuditChain(rows, anchor?)` reports the first bad row and why
(`hash_mismatch`, `broken_link`, `genesis`). The record you hash must be exactly
the fields you store, read back the same way (timestamps as ISO strings).
al-Idrisi uses it from Plan 16; Nizam can take it for its Plan 15.

## Next shared pieces (in order of when a build needs them)

| Piece                                     | First needed by   | Also used by                 |
| ----------------------------------------- | ----------------- | ---------------------------- |
| deck.gl aircraft layer and icons (`/map`) | al-Idrisi Plan 05 | Ibn Majid web, Nizam Plan 17 |
| AISStream feed parser (`/aisstream`)      | al-Idrisi Plan 09 | Nizam Plan 06                |
