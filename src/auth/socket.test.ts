import { afterEach, describe, expect, it, vi } from "vitest";
import { SocketAuth, SocketCloseCodes } from "./index.js";
import { createTestIssuer } from "./testing.js";

describe("SocketAuth", async () => {
  const issuer = await createTestIssuer();
  const verifier = issuer.verifier("test-api");
  afterEach(() => vi.useRealTimers());

  const setup = (mode: "off" | "optional" | "required", roles?: string[]) => {
    const close = vi.fn();
    const auth = new SocketAuth({
      mode,
      verifier,
      close,
      signInWithinMs: 1000,
      ...(roles ? { roles } : {}),
    });
    auth.start();
    return { auth, close };
  };

  it("closes a required connection that doesn't sign in in time", () => {
    vi.useFakeTimers();
    const { auth, close } = setup("required");
    expect(auth.allowed).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(close).toHaveBeenCalledWith(SocketCloseCodes.unauthorized, "sign in within 1 s");
  });

  it("lets a signed-in caller in, and closes when the token expires without a renewal", async () => {
    const token = await issuer.token({ username: "dana", ttlSec: 2 });
    vi.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { auth, close } = setup("required");
    const r = await auth.signIn(token);
    expect(r.ok && r.identity.username).toBe("dana");
    expect(auth.allowed).toBe(true);
    vi.advanceTimersByTime(500);
    expect(close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(close).toHaveBeenCalledWith(SocketCloseCodes.unauthorized, "token expired");
    expect(auth.allowed).toBe(false);
  });

  it("keeps the connection when the client renews before expiry", async () => {
    const [short, long] = [await issuer.token({ ttlSec: 2 }), await issuer.token({ ttlSec: 60 })];
    vi.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { auth, close } = setup("required");
    await auth.signIn(short);
    await auth.signIn(long);
    vi.advanceTimersByTime(5000);
    expect(close).not.toHaveBeenCalled();
    auth.stop();
  });

  it("refuses bad tokens and missing roles", async () => {
    const { auth, close } = setup("required", ["dispatcher"]);
    expect(await auth.signIn("nope")).toMatchObject({ ok: false, error: "invalid" });
    expect(await auth.signIn(await issuer.token({ ttlSec: -10 }))).toMatchObject({
      ok: false,
      error: "expired",
    });
    expect(close).not.toHaveBeenCalled();
    expect(await auth.signIn(await issuer.token({ roles: ["viewer"] }))).toMatchObject({
      ok: false,
      error: "forbidden",
    });
    expect(close).toHaveBeenCalledWith(
      SocketCloseCodes.forbidden,
      "needs one of the roles dispatcher",
    );
    close.mockClear();
    auth.stop();
    expect(close).not.toHaveBeenCalled();
  });

  it("lets anonymous callers stay when optional, and takes no tokens when off", async () => {
    vi.useFakeTimers();
    const opt = setup("optional");
    expect(opt.auth.allowed).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(opt.close).not.toHaveBeenCalled();
    vi.useRealTimers();
    const off = new SocketAuth({ mode: "off", close: vi.fn() });
    expect(await off.signIn("x")).toMatchObject({ ok: false, error: "off" });
    expect(() => new SocketAuth({ mode: "required", close: vi.fn() })).toThrow(/verifier/);
  });
});
