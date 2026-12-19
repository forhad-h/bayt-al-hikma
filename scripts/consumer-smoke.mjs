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

const packDir = mkdtempSync(join(tmpdir(), "platform-common-pack-"));
run("pnpm", ["pack", "--pack-destination", packDir], root);
const tarball = join(
  packDir,
  readdirSync(packDir).find((f) => f.endsWith(".tgz")),
);

const source = `
import { parseBBox, toOpenSkyBox, deadReckon } from "@forhad-h/platform-common/geo";
import { latLngToCellBigInt, polygonCovering } from "@forhad-h/platform-common/h3";
import { OpenSkyClient, statesToPositionEvents, creditsPerRequest } from "@forhad-h/platform-common/opensky";
import { parsePositionEvent, type PositionEvent } from "@forhad-h/platform-common/contracts";
import { canRead, highestClassification } from "@forhad-h/platform-common/classification";
import { formatAltitude } from "@forhad-h/platform-common/format";

const box = toOpenSkyBox(parseBBox("-74.3,40.4,-73.6,41"));
const client = new OpenSkyClient();
const events: PositionEvent[] = statesToPositionEvents({ time: 0, states: [] });
const out = [
  client.statesUrl(box),
  creditsPerRequest(box),
  latLngToCellBigInt(40.7, -74, 8).toString(16),
  polygonCovering({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] }, 5).length,
  parsePositionEvent({}).ok,
  canRead("SECRET", "C"),
  highestClassification(["U", "S"]),
  formatAltitude(1000),
  deadReckon({ lat: 0, lon: 0, speedMps: 1, headingDeg: 90 }, 10).lon,
  events.length,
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
          lib: ["ES2022", "DOM"],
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
        .replace(/const events: PositionEvent\[\]/, "const events"),
    );
    run("node", ["main.mjs"], dir);
    console.log(`consumer smoke (${name}): ok`);
  }
} finally {
  rmSync(packDir, { recursive: true, force: true });
}
