import { describe, expect, it, vi } from "vitest";
import {
  createBrowserAuth,
  oidcClientSettings,
  safeReturnTo,
  sessionUser,
  type OidcUser,
  type OidcUserManager,
} from "./index.js";

const user = (over: Partial<OidcUser> = {}): OidcUser => ({
  access_token: "tok-1",
  expired: false,
  expires_in: 300,
  refresh_token: "r",
  id_token: "id",
  profile: { sub: "u-dana", preferred_username: "dana", given_name: "Dana", family_name: "Rossi" },
  ...over,
});

function fakeManager(stored: OidcUser | null) {
  const handlers = {
    loaded: [] as ((u: OidcUser) => void)[],
    renewError: [] as ((e: Error) => void)[],
    signedOut: [] as (() => void)[],
  };
  let current = stored;
  const m = {
    getUser: vi.fn(async () => current),
    signinSilent: vi.fn(async () => {
      current = user({ access_token: "tok-2" });
      return current;
    }),
    signinRedirect: vi.fn(async () => undefined),
    signinRedirectCallback: vi.fn(async () => {
      current = user({ state: { returnTo: "/?x=1" } });
      return current;
    }),
    signoutRedirect: vi.fn(async () => undefined),
    removeUser: vi.fn(async () => {
      current = null;
    }),
    events: {
      addUserLoaded: (cb: (u: OidcUser) => void) => handlers.loaded.push(cb),
      removeUserLoaded: () => undefined,
      addSilentRenewError: (cb: (e: Error) => void) => handlers.renewError.push(cb),
      removeSilentRenewError: () => undefined,
      addUserSignedOut: (cb: () => void) => handlers.signedOut.push(cb),
      removeUserSignedOut: () => undefined,
    },
  } satisfies OidcUserManager;
  return { m, handlers };
}

const settled = (auth: ReturnType<typeof createBrowserAuth>) =>
  vi.waitFor(() => {
    if (auth.state.status === "loading") throw new Error("still loading");
  });

describe("createBrowserAuth", () => {
  it("starts signed in with a stored session, and names the user", async () => {
    const { m } = fakeManager(user());
    const auth = createBrowserAuth(m);
    await settled(auth);
    expect(auth.state).toEqual({
      status: "signed-in",
      user: { sub: "u-dana", username: "dana", name: "Dana Rossi", email: null },
    });
    expect(await auth.getAccessToken()).toBe("tok-1");
  });

  it("renews an expired stored token, once however many ask", async () => {
    const { m } = fakeManager(user({ expired: true }));
    const auth = createBrowserAuth(m);
    await settled(auth);
    expect(auth.state.status).toBe("signed-in");
    expect(m.signinSilent).toHaveBeenCalledTimes(1);
  });

  it("renews a token about to run out, sharing one renewal", async () => {
    const { m } = fakeManager(user({ expires_in: 5 }));
    const auth = createBrowserAuth(m);
    await settled(auth);
    m.signinSilent.mockClear();
    m.getUser.mockResolvedValue(user({ expires_in: 5 }));
    const tokens = await Promise.all([
      auth.getAccessToken(),
      auth.getAccessToken(),
      auth.getAccessToken(),
    ]);
    expect(tokens).toEqual(["tok-2", "tok-2", "tok-2"]);
    expect(m.signinSilent).toHaveBeenCalledTimes(1);
  });

  it("says expired when the session can't be renewed", async () => {
    const { m } = fakeManager(user({ expired: true }));
    m.signinSilent.mockRejectedValue(new Error("login_required"));
    const auth = createBrowserAuth(m);
    await settled(auth);
    expect(auth.state.status).toBe("expired");
    await expect(auth.getAccessToken()).rejects.toThrow();
  });

  it("starts signed out without a session, and signs in with a safe return path", async () => {
    const { m } = fakeManager(null);
    const auth = createBrowserAuth(m);
    await settled(auth);
    expect(auth.state.status).toBe("signed-out");
    await auth.signIn("//evil.example/x");
    expect(m.signinRedirect).toHaveBeenCalledWith({ state: { returnTo: "/" } });
    await auth.signIn("/map?z=3");
    expect(m.signinRedirect).toHaveBeenLastCalledWith({ state: { returnTo: "/map?z=3" } });
  });

  it("exchanges the code once on the callback and returns where to go", async () => {
    const { m } = fakeManager(null);
    const auth = createBrowserAuth(m);
    const seen: string[] = [];
    auth.subscribe((s) => seen.push(s.status));
    const [a, b] = await Promise.all([auth.completeSignIn(), auth.completeSignIn()]);
    expect([a, b]).toEqual(["/?x=1", "/?x=1"]);
    expect(m.signinRedirectCallback).toHaveBeenCalledTimes(1);
    expect(auth.state.status).toBe("signed-in");
    await settled(auth);
    expect(seen.at(-1)).toBe("signed-in");
  });

  it("follows the manager's events: renewals, failures, sign-out elsewhere", async () => {
    const { m, handlers } = fakeManager(user());
    const auth = createBrowserAuth(m);
    await settled(auth);
    const renewed = vi.fn();
    auth.onTokenRenewed(renewed);
    handlers.loaded[0]!(user({ access_token: "tok-3" }));
    expect(renewed).toHaveBeenCalledTimes(1);
    handlers.renewError[0]!(new Error("x"));
    await vi.waitFor(() => expect(auth.state.status).toBe("expired"));
    handlers.signedOut[0]!();
    expect(auth.state.status).toBe("signed-out");
  });

  it("signs out through the provider when it has an ID token", async () => {
    const { m } = fakeManager(user());
    const auth = createBrowserAuth(m);
    await settled(auth);
    await auth.signOut();
    expect(m.signoutRedirect).toHaveBeenCalledWith({ id_token_hint: "id" });
  });
});

describe("helpers", () => {
  it("builds code-flow settings", () => {
    const s = oidcClientSettings({
      issuer: "http://kc/realms/majid/",
      clientId: "majid-web",
      origin: "http://localhost:5173",
    });
    expect(s).toMatchObject({
      authority: "http://kc/realms/majid",
      redirect_uri: "http://localhost:5173/auth/callback",
      response_type: "code",
      scope: "openid profile email",
    });
  });
  it("allows only same-site return paths", () => {
    expect(safeReturnTo("/a?b")).toBe("/a?b");
    for (const bad of ["//x.example", "/\\x.example", "https://x.example", 3, undefined])
      expect(safeReturnTo(bad)).toBe("/");
  });
  it("names a user from whatever the profile has", () => {
    expect(sessionUser(user({ profile: { sub: "s", name: "Full Name", email: "a@b" } })).name).toBe(
      "Full Name",
    );
    expect(sessionUser(user({ profile: { sub: "s" } }))).toEqual({
      sub: "s",
      username: "s",
      name: "s",
      email: null,
    });
  });
});
