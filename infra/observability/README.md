# Shared observability stack

The OpenTelemetry Collector and OpenObserve, as every platform runs them in
development. First built in al-Idrisi Plan 07 (see its
`design/observability.md`: couple to OpenTelemetry, keep the backend
swappable behind the Collector); moved here so Ibn Majid, Nizam al-Mulk and
Ibn al-Haytham reuse it instead of building their own.

- `docker-compose.yml`: OpenObserve (UI on :5080) and the Collector (OTLP on
  :4318 HTTP and :4317 gRPC, its own metrics on :8888, health on :13133,
  fluentd forward on :24224 for container logs).
- `collector.yaml`: OTLP and fluentd in; memory limit, batching, container
  logs named after their Docker log tag; everything out to OpenObserve.
- `dashboards.mjs`: imports and checks a platform's saved dashboards.

## Use it

The tarball ships this folder, so a platform that installs bayt-al-hikma
includes it from its own compose file:

```yaml
include:
  - path: ../../node_modules/bayt-al-hikma/infra/observability/docker-compose.yml
```

Set `OBS_PLATFORM` (the namespace for forwarded logs) and, if the defaults
clash, the `OBS_*_PORT` variables. Point services at the Collector with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` and start the SDK with
`bayt-al-hikma/telemetry-node`. To forward a container's logs, give it Docker's
fluentd log driver:

```yaml
logging:
  driver: fluentd
  options:
    fluentd-address: 127.0.0.1:24224
    fluentd-async: "true"
    tag: majid-timescaledb
```

## Dashboards

`dashboards.mjs` (from al-Idrisi Plan 07) imports OpenObserve dashboard exports
from a folder of `.json` files, replacing any with the same title; `--verify` also
runs every panel's SQL and fails on errors. Keep each platform's dashboards in its
own repository and point the script at them:

```bash
node node_modules/bayt-al-hikma/infra/observability/dashboards.mjs infra/observability/dashboards --verify
```

al-Idrisi's `infra/observability/dashboards/idrisi-overview.json` is the pattern:
requests and p95 latency from SERVER spans, work and errors from the services'
own spans, warnings and the latest lines from forwarded database logs.

Swapping OpenObserve for the Grafana stack later changes `collector.yaml`
only; apps keep sending OTLP.
