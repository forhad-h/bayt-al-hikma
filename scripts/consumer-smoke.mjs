// Packs the library, installs the tarball into throwaway projects that resolve
// modules the way the platforms do (NodeNext like al-Idrisi and Ibn Majid,
// Bundler like Nizam al-Mulk), then typechecks and runs an import of every
// entry point. Catches a broken `exports` map or missing .d.ts before a release.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

const packDir = mkdtempSync(join(tmpdir(), "bayt-al-hikma-pack-"));
run("pnpm", ["pack", "--pack-destination", packDir], root);
const tarball = join(
  packDir,
  readdirSync(packDir).find((f) => f.endsWith(".tgz")),
);

const source = `
import { parseBBox, toOpenSkyBox, deadReckon } from "bayt-al-hikma/geo";
import { latLngToCellBigInt, polygonCovering } from "bayt-al-hikma/h3";
import { GeofenceIndex, coveringFor } from "bayt-al-hikma/geofence";
import { parseUsgsFeed, USGS_FEEDS } from "bayt-al-hikma/usgs";
import { telemetrySettingsFromEnv, withSpan, getTracer, injectTraceContext, extractTraceContext } from "bayt-al-hikma/telemetry";
import { OpenSkyClient, statesToPositionEvents, creditsPerRequest } from "bayt-al-hikma/opensky";
import { parsePositionEvent, encodePositionEventV2, decodePositionEventV2, POSITION_EVENT_V2_PROTO, type PositionEvent } from "bayt-al-hikma/contracts";
import { frameProtobuf, unframeProtobuf, SchemaRegistryClient, valueSubject } from "bayt-al-hikma/schema-registry";
import { canonicalPositionBytes, SIGNATURE_PREFIX } from "bayt-al-hikma/signing";
import { LamportClock, stableJson } from "bayt-al-hikma/crdt";
import { OutboxRelay, encodeMarker, type OutboxStore, type OutboxSink } from "bayt-al-hikma/outbox";
import { canRead, highestClassification } from "bayt-al-hikma/classification";
import { auditHash, verifyAuditChain } from "bayt-al-hikma/audit";
import { SocketAuth, bearerToken, identityFromClaims } from "bayt-al-hikma/auth";
import { createTestIssuer } from "bayt-al-hikma/auth/testing";
import { oidcClientSettings, safeReturnTo } from "bayt-al-hikma/auth-browser";
import { EndpointPool, mirrorMaker2Properties, regionalTopics } from "bayt-al-hikma/failover";
import { CoalescingSender } from "bayt-al-hikma/produce";
import { checkTlsMaterial, watchTlsFiles, keepServerTlsCurrent } from "bayt-al-hikma/tls-reload";
import { formatAltitude } from "bayt-al-hikma/format";

const box = toOpenSkyBox(parseBBox("-74.3,40.4,-73.6,41"));
const client = new OpenSkyClient();
const events: PositionEvent[] = statesToPositionEvents({ time: 0, states: [] });
const noStore: OutboxStore = { pending: async () => [], markPublished: async () => {} };
const noSink: OutboxSink = { publish: async () => {}, lastMarker: async () => null };
const out = [
  SIGNATURE_PREFIX,
  new OutboxRelay(noStore, noSink).stats.published,
  new LamportClock().tick(),
  typeof injectTraceContext === "function" && typeof extractTraceContext({}) === "object",
  stableJson({ b: 1, a: 2 }),
  encodeMarker({ ids: ["1", "2"], at: "x" }),
  canonicalPositionBytes({ schema_version: 1, event_id: "e", source: "sim", external_id: "x", asset_type: "vehicle", ts: "2026-01-01T00:00:00Z", lat: 1, lon: 2 }).length,
  client.statesUrl(box),
  creditsPerRequest(box),
  latLngToCellBigInt(40.7, -74, 8).toString(16),
  polygonCovering({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] }, 5).length,
  new GeofenceIndex([
    {
      id: "g",
      polygon: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
      covering: coveringFor({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] }),
    },
  ]).containing({ lat: 0.5, lon: 0.5 }).length,
  parsePositionEvent({}).ok,
  canRead("SECRET", "C"),
  (await auditHash(null, { a: 1 })).length,
  (await verifyAuditChain([])).ok,
  bearerToken("Bearer x"),
  new SocketAuth({ mode: "off", close: () => undefined }).allowed,
  oidcClientSettings({ issuer: "http://kc/realms/x", clientId: "web", origin: "http://localhost" }).redirect_uri,
  safeReturnTo("//x"),
  identityFromClaims({ sub: "a", exp: 1 }).username,
  (await (await createTestIssuer()).verifier("test-api").verify(await (await createTestIssuer()).token()).catch(() => "refused")) === "refused",
  new EndpointPool([{ name: "a", url: "http://a" }], { check: async () => true }).current().name,
  regionalTopics("t", "a", ["a", "b"]).length,
  new CoalescingSender({ sendBatch: async () => undefined }).waiting,
  typeof checkTlsMaterial === "function" && typeof watchTlsFiles === "function" && typeof keepServerTlsCurrent === "function",
  mirrorMaker2Properties({ clusters: { a: "x:9092", b: "y:9092" }, topics: ["t"] }).length > 0,
  highestClassification(["U", "S"]),
  formatAltitude(1000),
  deadReckon({ lat: 0, lon: 0, speedMps: 1, headingDeg: 90 }, 10).lon,
  events.length,
  parseUsgsFeed({ type: "FeatureCollection", features: [] }).earthquakes.length,
  USGS_FEEDS.m25Week.length > 0,
  telemetrySettingsFromEnv({}, { serviceName: "smoke" }).exporter,
  typeof withSpan === "function" && typeof getTracer("smoke").startActiveSpan === "function",
  decodePositionEventV2(
    unframeProtobuf(
      frameProtobuf(
        1,
        encodePositionEventV2({
          schema_version: 1,
          event_id: "e",
          source: "sim",
          external_id: "x",
          asset_type: "vehicle",
          ts: "2026-01-01T00:00:00.000Z",
          lat: 1,
          lon: 2,
        }),
      ),
    ).payload,
  ).ok,
  POSITION_EVENT_V2_PROTO.length > 0,
  new SchemaRegistryClient({ url: "http://localhost:8081" }).url,
  valueSubject("telemetry.raw"),
];
console.log(JSON.stringify(out));
`;

const variants = {
  nodenext: { module: "NodeNext", moduleResolution: "NodeNext" },
  bundler: { module: "ESNext", moduleResolution: "Bundler" },
};

try {
  for (const [name, options] of Object.entries(variants)) {
    const dir = join(packDir, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: `smoke-${name}`, private: true, type: "module" }),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          ...options,
          target: "ES2022",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: [],
          lib: ["ES2022", "ESNext.Disposable", "DOM"], // Disposable: @automerge/automerge types need it
        },
        files: ["main.ts"],
      }),
    );
    writeFileSync(join(dir, "main.ts"), source);
    run(
      "npm",
      [
        "install",
        "--no-audit",
        "--no-fund",
        "--silent",
        tarball,
        "@automerge/automerge@3.6.0",
        "jose@6.3.1",
        `typescript@${process.env.TS_VERSION ?? "5.9"}`,
      ],
      dir,
    );
    run(join(dir, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], dir);
    // Run the same imports in Node, as plain JavaScript.
    writeFileSync(
      join(dir, "main.mjs"),
      source
        .replace(/, type PositionEvent/, "")
        .replace(/const events: PositionEvent\[\]/, "const events")
        .replace(/, type OutboxStore, type OutboxSink/, "")
        .replace(/const (noStore|noSink): Outbox(Store|Sink)/g, "const $1"),
    );
    run("node", ["main.mjs"], dir);
    console.log(`consumer smoke (${name}): ok`);
  }
} finally {
  rmSync(packDir, { recursive: true, force: true });
}
