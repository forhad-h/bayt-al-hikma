# platform-common

Shared code and contracts for the five platforms:
[al-Idrisi](https://github.com/forhad-h/idrisi-platform) (sense),
[Ibn Majid](https://github.com/forhad-h/majid-platform) (track),
[Nizam al-Mulk](https://github.com/forhad-h/nizam-platform) (decide),
[Ibn al-Haytham](https://github.com/forhad-h/haytham-platform) (test) and
[Ibn Sina](https://github.com/forhad-h/ibn-sina-platform) (analyse).

Anything two platforms would otherwise build twice lives here once, with tests.
TypeScript platforms import the package; Go and Python services use the
language-neutral contracts in [`spec/`](spec).

| Entry point                                | What it holds                                                                                                                                                                              | Came from                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `@forhad-h/platform-common/opensky`        | OpenSky `/states/all` client (anonymous or OAuth2), strict state-vector parser, mapping to position events, credit budget, backoff, fixture replay                                         | al-Idrisi worker, Ibn Majid adapter, Nizam feeds                     |
| `@forhad-h/platform-common/geo`            | One `BBox` shape (GeoJSON order, antimeridian-aware), parsing in either order, OpenSky box conversion, haversine, bearing, great-circle dead reckoning and interpolation, point-in-polygon | Ibn Majid `packages/geo`, Nizam `core/geo`, al-Idrisi `opensky/bbox` |
| `@forhad-h/platform-common/h3`             | Validated H3 helpers, BIGINT encoding, parents/children, polygon coverings for geofences                                                                                                   | al-Idrisi `packages/h3`, Ibn Majid `packages/geo`                    |
| `@forhad-h/platform-common/contracts`      | Position event v1 type, validator, encode/decode, asset key                                                                                                                                | Ibn Majid `packages/contracts`                                       |
| `@forhad-h/platform-common/classification` | Classification levels, aliases, aggregation, no-read-up check, banners and portion marks                                                                                                   | Ibn Sina briefings, Nizam access, al-Idrisi entity types             |
| `@forhad-h/platform-common/format`         | Altitude, speed, heading, coordinate and age formatting; altitude colour ramp for MapLibre and deck.gl                                                                                     | Ibn Majid web, Nizam web                                             |
| `spec/position-event.v1.schema.json`       | JSON Schema of the position event (Go, Python, any language)                                                                                                                               | Ibn Majid telemetry event v1                                         |
| `spec/classification-levels.json`          | Classification levels and aliases as data                                                                                                                                                  | Ibn Sina, Nizam                                                      |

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

Bump `version` in `package.json`, merge, then push a tag `vX.Y.Z`. The release
workflow runs the checks and attaches `forhad-h-platform-common-X.Y.Z.tgz` to a
GitHub release, which the platforms install by URL.
