#!/usr/bin/env node
// Imports a platform's OpenObserve alerts and the webhook they notify, so every
// platform keeps its alert rules in its own repository next to its dashboards.
// Each alert replaces any existing one with the same name, so running it twice
// leaves one copy.
//
//   node <bayt-al-hikma>/infra/observability/alerts.mjs <dir>             # import
//   node <bayt-al-hikma>/infra/observability/alerts.mjs <dir> --verify    # import, then run every
//                                                   # alert's SQL and fail on errors
//   node <bayt-al-hikma>/infra/observability/alerts.mjs <dir> --fire      # also send each alert
//                                                   # once and wait for it to reach this script
//   node <bayt-al-hikma>/infra/observability/alerts.mjs listen            # print notifications
//                                                   # as they arrive (development receiver)
//
// <dir> holds one OpenObserve alert per .json file (the body of
// POST /api/v2/{org}/alerts: name, stream_type, stream_name, query_condition,
// trigger_condition, ...). `destinations` may be left out: the script fills in
// the webhook below.
//
// Settings: OPENOBSERVE_URL (http://localhost:5080), OPENOBSERVE_ORG (default),
// OPENOBSERVE_USER, OPENOBSERVE_PASSWORD (the login the stack was started with);
// OBS_ALERT_DESTINATION (the webhook's name, default platform-alerts);
// OBS_ALERT_WEBHOOK_URL (where notifications go; default the development
// receiver, http://host.docker.internal:<OBS_ALERT_RECEIVER_PORT>/openobserve);
// OBS_ALERT_RECEIVER_PORT (9099, for `listen` and --fire). OpenObserve refuses
// webhooks to private addresses unless their host is in ZO_SSRF_ALLOWED_HOSTS,
// which the shared docker-compose.yml sets to host.docker.internal.
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const base = (process.env.OPENOBSERVE_URL ?? "http://localhost:5080").replace(/\/+$/, "");
const org = process.env.OPENOBSERVE_ORG ?? "default";
const user = process.env.OPENOBSERVE_USER ?? "admin@platform.local";
const password = process.env.OPENOBSERVE_PASSWORD ?? "Platform-dev-2026!";
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const receiverPort = Number(process.env.OBS_ALERT_RECEIVER_PORT ?? 9099);
const destination = process.env.OBS_ALERT_DESTINATION ?? "platform-alerts";
const webhook =
  process.env.OBS_ALERT_WEBHOOK_URL ?? `http://host.docker.internal:${receiverPort}/openobserve`;

async function api(method, path, body) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

/** A development receiver: calls `onAlert` with each notification's title. */
function listen(onAlert) {
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        if (body.length < 65_536) body += c;
      });
      req.on("end", () => {
        let title = body.slice(0, 200);
        try {
          title = JSON.parse(body).title ?? title;
        } catch {
          // a text template
        }
        onAlert(title, body);
        res.end("ok");
      });
    });
    server.listen(receiverPort, "0.0.0.0", () => resolveServer(server));
  });
}

async function waitForOpenObserve() {
  for (let i = 0; i < 30; i += 1) {
    try {
      if ((await api("GET", `/v2/${org}/alerts`)).status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`OpenObserve not answering at ${base}`);
}

async function saveDestination() {
  const body = {
    name: destination,
    url: webhook,
    method: "post",
    type: "http",
    template: "prebuilt_default",
    skip_tls_verify: false,
  };
  const existing = await api(
    "GET",
    `/${org}/alerts/destinations/${encodeURIComponent(destination)}`,
  );
  const saved =
    existing.status === 200
      ? await api("PUT", `/${org}/alerts/destinations/${encodeURIComponent(destination)}`, body)
      : await api("POST", `/${org}/alerts/destinations`, body);
  if (saved.status !== 200)
    throw new Error(`destination "${destination}": ${saved.status} ${saved.text}`);
  console.log(`alerts: destination "${destination}" -> ${webhook}`);
}

async function importAlert(dir, file) {
  const alert = JSON.parse(readFileSync(join(dir, file), "utf8"));
  if (!alert.destinations?.length) alert.destinations = [destination];
  const existing = await api("GET", `/v2/${org}/alerts`);
  for (const a of existing.json?.list ?? []) {
    if (a.name === alert.name) await api("DELETE", `/v2/${org}/alerts/${a.alert_id}`);
  }
  const made = await api("POST", `/v2/${org}/alerts`, alert);
  if (made.status !== 200) throw new Error(`${file}: import failed (${made.status}) ${made.text}`);
  console.log(`alerts: imported "${alert.name}"`);
  return { ...alert, id: made.json?.id };
}

/** Runs the alert's SQL over its own period. Streams with no data yet are skipped. */
async function verify(alert) {
  const end = Date.now() * 1000;
  const start = end - (alert.trigger_condition?.period ?? 60) * 60 * 1_000_000;
  const res = await api("POST", `/${org}/_search?type=${alert.stream_type}`, {
    query: { sql: alert.query_condition.sql, start_time: start, end_time: end, from: 0, size: 10 },
  });
  if (res.status === 200) {
    console.log(`alerts: ok "${alert.name}" (${JSON.stringify(res.json?.hits?.[0] ?? null)})`);
    return true;
  }
  if (/stream .*not found|Search stream not found/i.test(res.text)) {
    console.log(
      `alerts: skipped "${alert.name}" (no ${alert.stream_type} data in ${alert.stream_name} yet)`,
    );
    return true;
  }
  console.error(`alerts: FAIL "${alert.name}" (${res.status}) ${res.text.slice(0, 300)}`);
  return false;
}

/** Sends every alert once (OpenObserve's manual trigger) and waits for each to arrive. */
async function fire(alerts) {
  const waiting = new Set(alerts.map((a) => a.name));
  const server = await listen((title) => {
    for (const name of waiting) {
      if (title.includes(name)) {
        waiting.delete(name);
        console.log(`alerts: received "${name}"`);
      }
    }
  });
  try {
    for (const a of alerts) {
      const res = await api("PATCH", `/v2/${org}/alerts/${a.id}/trigger`);
      if (res.status !== 200 || res.json?.warning)
        throw new Error(`"${a.name}": trigger failed (${res.status}) ${res.text}`);
    }
    const deadline = Date.now() + 90_000;
    while (waiting.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    if (waiting.size > 0) throw new Error(`never reached ${webhook}: ${[...waiting].join(", ")}`);
  } finally {
    server.close();
  }
}

const args = process.argv.slice(2);
if (args[0] === "listen") {
  await listen((title, body) => console.log(`${new Date().toISOString()} ${title}\n${body}\n`));
  console.log(`alerts: listening on :${receiverPort} for OpenObserve notifications`);
} else {
  const dirArg = args.find((a) => !a.startsWith("--"));
  if (!dirArg) {
    console.error(
      "usage: alerts.mjs <dir with alert .json files> [--verify] [--fire] | alerts.mjs listen",
    );
    process.exit(2);
  }
  const dir = resolve(dirArg);
  await waitForOpenObserve();
  await saveDestination();
  const alerts = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort())
    alerts.push(await importAlert(dir, file));
  if (args.includes("--verify") || args.includes("--fire")) {
    const results = [];
    for (const a of alerts) results.push(await verify(a));
    if (results.includes(false))
      throw new Error(`${results.filter((r) => !r).length} alert queries failed`);
  }
  if (args.includes("--fire")) await fire(alerts);
}
