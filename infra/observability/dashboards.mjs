#!/usr/bin/env node
// Imports saved OpenObserve dashboards (JSON exports) into the shared telemetry
// stack, from al-Idrisi Plan 07. Each dashboard replaces any existing one with the
// same title, so running it twice leaves one copy.
//
//   node <bayt-al-hikma>/infra/observability/dashboards.mjs <dir>            # import
//   node <bayt-al-hikma>/infra/observability/dashboards.mjs <dir> --verify   # import, then run
//                                                    # every panel's SQL and fail on errors
//
// Settings: OPENOBSERVE_URL (http://localhost:5080), OPENOBSERVE_ORG (default),
// OPENOBSERVE_USER, OPENOBSERVE_PASSWORD (the login the stack was started with).
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const dirArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!dirArg) {
  console.error("usage: dashboards.mjs <dir with dashboard .json files> [--verify]");
  process.exit(2);
}
const dir = resolve(dirArg);
const base = (process.env.OPENOBSERVE_URL ?? "http://localhost:5080").replace(/\/+$/, "");
const org = process.env.OPENOBSERVE_ORG ?? "default";
const user = process.env.OPENOBSERVE_USER ?? "admin@platform.local";
const password = process.env.OPENOBSERVE_PASSWORD ?? "Platform-dev-2026!";
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

async function api(method, path, body) {
  const res = await fetch(`${base}/api/${org}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}

async function waitForOpenObserve() {
  for (let i = 0; i < 30; i += 1) {
    try {
      if ((await api("GET", "/dashboards")).status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`OpenObserve not answering at ${base}`);
}

async function importDashboard(file) {
  const dashboard = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const existing = await api("GET", "/dashboards");
  for (const d of existing.json?.dashboards ?? []) {
    if (d.title === dashboard.title) await api("DELETE", `/dashboards/${d.dashboard_id}`);
  }
  const made = await api("POST", "/dashboards", dashboard);
  if (made.status !== 200) throw new Error(`${file}: import failed (${made.status}) ${made.text}`);
  console.log(`dashboards: imported "${dashboard.title}"`);
  return dashboard;
}

/** Runs each panel's SQL over the last day. Streams with no data yet are skipped. */
async function verify(dashboard) {
  const end = Date.now() * 1000;
  const start = end - 24 * 3600 * 1_000_000;
  let failures = 0;
  for (const tab of dashboard.tabs) {
    for (const panel of tab.panels) {
      for (const query of panel.queries) {
        const type = query.fields.stream_type;
        const res = await api("POST", `/_search?type=${type}`, {
          query: { sql: query.query, start_time: start, end_time: end, from: 0, size: 10 },
        });
        if (res.status === 200) {
          console.log(`dashboards: ok "${panel.title}" (${res.json?.hits?.length ?? 0} rows)`);
        } else if (/stream .*not found|Search stream not found/i.test(res.text)) {
          console.log(`dashboards: skipped "${panel.title}" (no ${type} data yet)`);
        } else {
          failures += 1;
          console.error(
            `dashboards: FAIL "${panel.title}" (${res.status}) ${res.text.slice(0, 300)}`,
          );
        }
      }
    }
  }
  if (failures > 0) throw new Error(`${failures} panel queries failed`);
}

await waitForOpenObserve();
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort();
for (const file of files) {
  const dashboard = await importDashboard(file);
  if (process.argv.includes("--verify")) await verify(dashboard);
}
