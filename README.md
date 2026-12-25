# Bayt al-Hikma

The House of Wisdom: shared code and contracts for the five platforms:
[al-Idrisi](https://github.com/forhad-h/idrisi-platform) (sense),
[Ibn Majid](https://github.com/forhad-h/majid-platform) (track),
[Nizam al-Mulk](https://github.com/forhad-h/nizam-platform) (decide),
[Ibn al-Haytham](https://github.com/forhad-h/haytham-platform) (test) and
[Ibn Sina](https://github.com/forhad-h/ibn-sina-platform) (analyse).

Anything two platforms would otherwise build twice lives here once, with tests.
TypeScript platforms import the package; Go and Python services use the
language-neutral contracts in [`spec/`](spec).

| Entry point                          | What it holds                                                                                                                                                                                                                                                                             | Came from                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `bayt-al-hikma/opensky`              | OpenSky `/states/all` client (anonymous or OAuth2), strict state-vector parser, mapping to position events, credit budget, backoff, fixture replay                                                                                                                                        | al-Idrisi worker, Ibn Majid adapter, Nizam feeds                     |
| `bayt-al-hikma/usgs`                 | USGS earthquake GeoJSON feeds: strict parser (bad features skipped and counted, latest revision wins), conditional-GET client (ETag), mapping to position events                                                                                                                          | al-Idrisi Plan 10                                                    |
| `bayt-al-hikma/geo`                  | One `BBox` shape (GeoJSON order, antimeridian-aware), parsing in either order, OpenSky box conversion, haversine, bearing, great-circle dead reckoning and interpolation, point-in-polygon                                                                                                | Ibn Majid `packages/geo`, Nizam `core/geo`, al-Idrisi `opensky/bbox` |
| `bayt-al-hikma/h3`                   | Validated H3 helpers, BIGINT encoding, parents/children, polygon coverings for geofences                                                                                                                                                                                                  | al-Idrisi `packages/h3`, Ibn Majid `packages/geo`                    |
| `bayt-al-hikma/geofence`             | Geofence evaluator: adaptive H3 covering (finest resolution up to 7 under 10,000 cells), cell index, exact point-in-polygon; which geofences hold a point, occupancy for many points                                                                                                      | al-Idrisi Plan 11                                                    |
| `bayt-al-hikma/contracts`            | Position event v1 type, validator, encode/decode, asset key; position event v2 (Protobuf) encode/decode and its `.proto` text                                                                                                                                                             | Ibn Majid `packages/contracts`                                       |
| `bayt-al-hikma/schema-registry`      | Schema registry REST client (register, compatibility check and level, fetch by id) and the registry wire format (magic byte, schema id, Protobuf message indexes)                                                                                                                         | Ibn Majid plan 05                                                    |
| `bayt-al-hikma/signing`              | Ed25519 signatures on position events: canonical bytes that survive v1 JSON and v2 Protobuf, sign, verify, key generation (Web Crypto, no dependency)                                                                                                                                     | Ibn Majid plan 11                                                    |
| `bayt-al-hikma/outbox`               | Transactional outbox relay over injected store and broker ports: exactly-once hand-off with a commit marker, crash recovery, compact id ranges, Postgres DDL (no dependency)                                                                                                              | Ibn Majid plan 13                                                    |
| `bayt-al-hikma/crdt`                 | Offline sync for Automerge documents: Lamport clock, change exchange by heads, base64 transport, a replay that checks merges converge in every order (optional peer `@automerge/automerge`)                                                                                               | Ibn Majid plan 12                                                    |
| `bayt-al-hikma/failover`             | Multi-region helpers: an endpoint pool that health-checks regions and fails over on a failed request (and back once the preferred region recovers), `withFailover`, and Kafka MirrorMaker 2 configuration for active-active topics with the per-region topic list (no dependency)         | Ibn Majid plan 16                                                    |
| `bayt-al-hikma/auth`                 | OIDC access tokens: `createTokenVerifier` (issuer, audience, expiry, signature from the provider's discovered keys), `Identity` with roles from Keycloak, Auth0, Entra ID or Cognito claims, `bearerToken`, `hasAnyRole`; `/auth/testing` signs tokens for tests (peer dependency `jose`) | Nizam al-Mulk (Keycloak operator sign-in), Ibn Majid                 |
| `bayt-al-hikma/audit`                | Hash-chained audit log: canonical JSON, `auditHash` (SHA-256 over the previous hash and the record), `verifyAuditChain` that names the first altered, removed or forged row (Web Crypto, no dependency)                                                                                   | al-Idrisi plan 16, Nizam plan 15                                     |
| `bayt-al-hikma/telemetry`            | OpenTelemetry helpers on `@opentelemetry/api` only: settings from `OTEL_*`, the shared resource attributes, `withSpan`, tracer and meter getters, lazy metric instruments safe to declare before the SDK starts, W3C trace context into and out of message headers                        | al-Idrisi Plan 06                                                    |
| `bayt-al-hikma/telemetry-node`       | Starts the SDK in a Node service: OTLP/HTTP (or console) traces and metrics, async context; no module patching, so it works in bundled apps. SDK packages are optional peers                                                                                                              | al-Idrisi Plan 06                                                    |
| `infra/observability/`               | Compose file and Collector config for the shared telemetry stack (OTel Collector + OpenObserve, container logs via fluentd), dashboard and alert importers; shipped in the tarball for `include:`                                                                                         | al-Idrisi Plan 07, Ibn Majid plan 14                                 |
| `bayt-al-hikma/classification`       | Classification levels, aliases, aggregation, no-read-up check, banners and portion marks                                                                                                                                                                                                  | Ibn Sina briefings, Nizam access, al-Idrisi entity types             |
| `bayt-al-hikma/format`               | Altitude, speed, heading, coordinate and age formatting; altitude colour ramp for MapLibre and deck.gl                                                                                                                                                                                    | Ibn Majid web, Nizam web                                             |
| `spec/position-event.v1.schema.json` | JSON Schema of the position event (Go, Python, any language)                                                                                                                                                                                                                              | Ibn Majid telemetry event v1                                         |
| `spec/position-event.v2.proto`       | Protobuf schema of the position event (v2 encoding of the same fields)                                                                                                                                                                                                                    | Ibn Majid plan 05                                                    |
| `spec/classification-levels.json`    | Classification levels and aliases as data                                                                                                                                                                                                                                                 | Ibn Sina, Nizam                                                      |

How each platform consumes this, and which roadmap plans should now reuse it
instead of building their own, is in [docs/reuse-guide.md](docs/reuse-guide.md).

## Develop

Node 22.12+ and pnpm 10.

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm test:consumer   # packs, installs into NodeNext and Bundler projects, imports everything
```

## Release

Bump `version` in `package.json` and merge to `main`. The release workflow sees a
version with no release yet, runs the checks, creates the tag `vX.Y.Z` and attaches
`bayt-al-hikma-X.Y.Z.tgz` to a GitHub release, which the platforms install by URL.
