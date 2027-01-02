import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type Server, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkTlsMaterial,
  keepServerTlsCurrent,
  readTlsMaterial,
  watchTlsFiles,
  type TlsWatcher,
} from "./index.js";

const fixture = (name: string) => join(import.meta.dirname, "__fixtures__", name);
const ca = readFileSync(fixture("ca.crt"));

let dir: string;
let watcher: TlsWatcher | undefined;
let server: Server | undefined;
const files = () => ({
  key: join(dir, "tls.key"),
  cert: join(dir, "tls.crt"),
  ca: join(dir, "ca.crt"),
});
function install(which: "a" | "b") {
  copyFileSync(fixture(`server-${which}.key`), join(dir, "tls.key"));
  copyFileSync(fixture(`server-${which}.crt`), join(dir, "tls.crt"));
  copyFileSync(fixture("ca.crt"), join(dir, "ca.crt"));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tls-reload-"));
  install("a");
});
afterEach(async () => {
  watcher?.stop();
  watcher = undefined;
  if (server) await new Promise((r) => server!.close(r));
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("checkTlsMaterial", () => {
  it("accepts a key and its certificate, and counts the CAs", async () => {
    const info = checkTlsMaterial(await readTlsMaterial(files()));
    expect(info.subject).toBe("CN=server-a");
    expect(info.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(info.caCount).toBe(1);
  });

  it("refuses a key that isn't the certificate's", async () => {
    copyFileSync(fixture("server-b.key"), join(dir, "tls.key"));
    expect(() => checkTlsMaterial(readTlsMaterialSync())).toThrow(/isn't the certificate's/);
  });

  it("refuses a CA file without a certificate, and takes one with two", async () => {
    writeFileSync(join(dir, "ca.crt"), "not a certificate\n");
    expect(() => checkTlsMaterial(readTlsMaterialSync())).toThrow(/holds no certificate/);
    writeFileSync(join(dir, "ca.crt"), Buffer.concat([ca, ca]));
    expect(checkTlsMaterial(readTlsMaterialSync()).caCount).toBe(2);
  });
});

function readTlsMaterialSync() {
  const f = files();
  return { key: readFileSync(f.key), cert: readFileSync(f.cert), ca: readFileSync(f.ca) };
}

describe("watchTlsFiles", () => {
  it("hands over a changed set once, and not the set it started with", async () => {
    const seen: string[] = [];
    watcher = watchTlsFiles({
      files: files(),
      intervalMs: 60_000,
      onChange: (_m, info) => void seen.push(info.subject),
    });
    expect(await watcher.check()).toBe(false); // the starting point
    expect(await watcher.check()).toBe(false); // unchanged
    install("b");
    expect(await watcher.check()).toBe(true);
    expect(await watcher.check()).toBe(false);
    expect(seen).toEqual(["CN=server-b"]);
  });

  it("keeps the old set while the new one is half written, then takes it when whole", async () => {
    const seen: string[] = [];
    const errors: string[] = [];
    watcher = watchTlsFiles({
      files: files(),
      initial: readTlsMaterialSync(),
      intervalMs: 60_000,
      onChange: (_m, info) => void seen.push(info.subject),
      onError: (e) => errors.push(e.message),
    });
    copyFileSync(fixture("server-b.crt"), join(dir, "tls.crt")); // the key is still a's
    expect(await watcher.check()).toBe(false);
    expect(await watcher.check()).toBe(false); // reported once
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/isn't the certificate's/);
    copyFileSync(fixture("server-b.key"), join(dir, "tls.key"));
    expect(await watcher.check()).toBe(true);
    expect(seen).toEqual(["CN=server-b"]);
  });

  it("reports a file it can't read and carries on", async () => {
    const errors: string[] = [];
    watcher = watchTlsFiles({
      files: files(),
      initial: readTlsMaterialSync(),
      intervalMs: 60_000,
      onChange: () => {},
      onError: (e) => errors.push(e.message),
    });
    rmSync(join(dir, "tls.key"));
    expect(await watcher.check()).toBe(false);
    expect(errors[0]).toMatch(/ENOENT/);
  });

  it("tries a set again when onChange failed", async () => {
    let calls = 0;
    watcher = watchTlsFiles({
      files: files(),
      initial: readTlsMaterialSync(),
      intervalMs: 60_000,
      onChange: () => {
        calls++;
        if (calls === 1) throw new Error("not now");
      },
      onError: () => {},
    });
    install("b");
    expect(await watcher.check()).toBe(false);
    expect(await watcher.check()).toBe(true);
    expect(calls).toBe(2);
  });

  it("reads on its own every intervalMs", async () => {
    const seen: string[] = [];
    watcher = watchTlsFiles({
      files: files(),
      initial: readTlsMaterialSync(),
      intervalMs: 20,
      onChange: (_m, i) => void seen.push(i.subject),
    });
    install("b");
    await expect.poll(() => seen, { timeout: 2000 }).toEqual(["CN=server-b"]);
  });
});

describe("keepServerTlsCurrent", () => {
  // TLS 1.3 sends its session ticket after the handshake, hence the short wait.
  function peer(
    port: number,
    session?: Buffer,
  ): Promise<{ socket: TLSSocket; subject: string; session?: Buffer }> {
    return new Promise((resolve, reject) => {
      let ticket: Buffer | undefined;
      const socket = connect({ port, host: "127.0.0.1", servername: "localhost", ca, session });
      socket.on("session", (t: Buffer) => (ticket = t));
      socket.once("secureConnect", () =>
        setTimeout(
          () =>
            resolve({
              socket,
              subject: socket.getPeerCertificate().subject?.CN as string,
              session: ticket,
            }),
          50,
        ),
      );
      socket.on("error", reject);
    });
  }

  it("serves new connections the new certificate, and open ones carry on", async () => {
    const start = readTlsMaterialSync();
    server = createServer({ key: start.key, cert: start.cert, minVersion: "TLSv1.2" }, (s) =>
      s.pipe(s),
    );
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const reloads: string[] = [];
    watcher = keepServerTlsCurrent(server, {
      files: { key: files().key, cert: files().cert },
      initial: { key: start.key, cert: start.cert },
      intervalMs: 60_000,
      contextOptions: { minVersion: "TLSv1.2" },
      onReload: (info) => reloads.push(info.subject),
    });

    const before = await peer(port);
    expect(before.subject).toBe("server-a");
    install("b");
    expect(await watcher.check()).toBe(true);
    expect(reloads).toEqual(["CN=server-b"]);

    const after = await peer(port);
    expect(after.subject).toBe("server-b");
    // The connection made before the change still works, on server-a's certificate.
    const echo = new Promise<string>((r) => before.socket.once("data", (d) => r(d.toString())));
    before.socket.write("still here");
    expect(await echo).toBe("still here");
    expect(before.socket.getPeerCertificate().subject.CN).toBe("server-a");
    before.socket.destroy();
    after.socket.destroy();
  });

  it("makes clients with a session from before the change do a full handshake", async () => {
    // Ticket keys given to the server (as replicas behind one load balancer share
    // them) outlive setSecureContext, so a session from before a change resumes on
    // the old certificate unless the keys change too.
    const start = readTlsMaterialSync();
    const ticketKeys = Buffer.alloc(48, 7);
    for (const keepSessions of [true, false]) {
      install("a");
      server = createServer({ key: start.key, cert: start.cert, ticketKeys }, (s) => s.resume());
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      watcher = keepServerTlsCurrent(server, {
        files: { key: files().key, cert: files().cert },
        initial: { key: start.key, cert: start.cert },
        intervalMs: 60_000,
        keepSessions,
      });
      const first = await peer(port);
      first.socket.destroy();
      expect(first.session).toBeDefined();
      install("b");
      expect(await watcher.check()).toBe(true);
      const after = await peer(port, first.session);
      const reused = after.socket.isSessionReused();
      after.socket.destroy();
      if (keepSessions) {
        expect(reused).toBe(true);
      } else {
        expect(reused).toBe(false);
        expect(after.subject).toBe("server-b");
      }
      watcher.stop();
      await new Promise((r) => server!.close(r));
      server = undefined;
    }
  });
});
