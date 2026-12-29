/**
 * Browser sign-in against an OIDC provider (authorization code flow with PKCE),
 * from Nizam al-Mulk's operator sign-in (its AuthProvider and callback page),
 * without React: a session that a map or dashboard in any framework can follow.
 *
 * It drives an oidc-client-ts `UserManager` (or anything shaped like one), which
 * the app creates with `oidcClientSettings()`, so this module has no runtime
 * dependency. What it adds over the bare client:
 *   - one answer about the session at start (stored, renewed, or signed out),
 *     and `expired` when a session ends, so the UI can say so;
 *   - `getAccessToken()` that renews a token about to run out, one renewal at a
 *     time however many callers ask;
 *   - the code exchange on the callback page done once (React's strict mode runs
 *     effects twice), returning only a same-site path to go back to.
 */

/** The parts of an oidc-client-ts `User` this module reads. */
export interface OidcUser {
  access_token: string;
  expired?: boolean | undefined;
  expires_in?: number | undefined;
  refresh_token?: string | undefined;
  id_token?: string | undefined;
  state?: unknown;
  profile: {
    sub: string;
    name?: string | undefined;
    given_name?: string | undefined;
    family_name?: string | undefined;
    preferred_username?: string | undefined;
    email?: string | undefined;
  };
}

/** The parts of an oidc-client-ts `UserManager` this module calls. */
export interface OidcUserManager {
  getUser(): Promise<OidcUser | null>;
  signinSilent(): Promise<OidcUser | null>;
  signinRedirect(args?: { state?: unknown }): Promise<void>;
  signinRedirectCallback(url?: string): Promise<OidcUser>;
  signoutRedirect(args?: { id_token_hint?: string }): Promise<void>;
  removeUser(): Promise<void>;
  events: {
    addUserLoaded(cb: (u: OidcUser) => void): void;
    removeUserLoaded(cb: (u: OidcUser) => void): void;
    addSilentRenewError(cb: (e: Error) => void): void;
    removeSilentRenewError(cb: (e: Error) => void): void;
    addUserSignedOut(cb: () => void): void;
    removeUserSignedOut(cb: () => void): void;
  };
}

export interface OidcClientOptions {
  /** OIDC issuer, e.g. http://localhost:8180/realms/majid. */
  issuer: string;
  /** The public client's id. */
  clientId: string;
  /** The app's origin (window.location.origin). */
  origin: string;
  /** Where the provider sends the browser back (default /auth/callback). */
  callbackPath?: string;
  /** Extra scopes after `openid profile email`. */
  scopes?: string[];
}

/**
 * Settings for `new UserManager(...)`: code flow with PKCE, the user kept in
 * sessionStorage (one session per tab; the provider's own cookie signs new tabs
 * in), tokens renewed in the background, and no session-check iframe (it needs
 * third-party cookies; expiry shows up as a failed renewal instead). Pass
 * `userStore: new WebStorageStateStore({ store: window.sessionStorage })` with it.
 */
export function oidcClientSettings(o: OidcClientOptions) {
  return {
    authority: o.issuer.replace(/\/$/, ""),
    client_id: o.clientId,
    redirect_uri: `${o.origin}${o.callbackPath ?? "/auth/callback"}`,
    post_logout_redirect_uri: `${o.origin}/`,
    response_type: "code",
    scope: ["openid", "profile", "email", ...(o.scopes ?? [])].join(" "),
    automaticSilentRenew: true,
    accessTokenExpiringNotificationTimeInSeconds: 60,
    monitorSession: false,
  } as const;
}

export type SessionStatus = "loading" | "signed-out" | "expired" | "signed-in";

export interface SessionUser {
  sub: string;
  username: string;
  /** Display name: `name`, else given and family names, else the username. */
  name: string;
  email: string | null;
}

export interface SessionState {
  status: SessionStatus;
  user: SessionUser | null;
}

export interface BrowserAuth {
  /** The session now. */
  readonly state: SessionState;
  /** Calls `listener` on every change; returns the unsubscribe. */
  subscribe(listener: (state: SessionState) => void): () => void;
  /** Fires after each renewed token, so open sockets can pass the new one on. */
  onTokenRenewed(listener: () => void): () => void;
  /** A current access token, renewed first if it runs out within `minSeconds` (15). Rejects, and the status becomes `expired`, when the session can't be renewed. */
  getAccessToken(minSeconds?: number): Promise<string>;
  /** Sends the browser to the provider's sign-in page; comes back to `returnTo` (a same-site path). */
  signIn(returnTo?: string): Promise<void>;
  signOut(): Promise<void>;
  /** On the callback page: exchanges the code (once) and resolves to the path to go back to. */
  completeSignIn(): Promise<string>;
  /** Stops listening to the manager's events. */
  dispose(): void;
}

/** Only same-site paths may be a return address. */
export function safeReturnTo(value: unknown): string {
  return typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.startsWith("/\\")
    ? value
    : "/";
}

export function isUsable(user: OidcUser | null | undefined): boolean {
  return !!user && !user.expired && !!user.access_token;
}

export function sessionUser(u: OidcUser): SessionUser {
  const p = u.profile;
  const username = p.preferred_username || p.sub;
  const name = p.name || [p.given_name, p.family_name].filter(Boolean).join(" ") || username;
  return { sub: p.sub, username, name, email: p.email ?? null };
}

/**
 * Follows one browser session. Starts at `loading` and settles once on the first
 * answer: a stored usable user, a renewed one (the access token ran out while the
 * tab was closed), or signed out.
 */
export function createBrowserAuth(manager: OidcUserManager): BrowserAuth {
  let state: SessionState = { status: "loading", user: null };
  let decided = false;
  let renewing: Promise<OidcUser> | null = null;
  let exchange: Promise<string> | null = null;
  const listeners = new Set<(s: SessionState) => void>();
  const renewedListeners = new Set<() => void>();

  const set = (status: SessionStatus, user: OidcUser | null) => {
    state = { status, user: user ? sessionUser(user) : null };
    for (const l of listeners) l(state);
  };

  const renew = (): Promise<OidcUser> => {
    renewing ??= manager
      .signinSilent()
      .then((u) => {
        if (!u || !isUsable(u)) throw new Error("session could not be renewed");
        return u;
      })
      .finally(() => {
        renewing = null;
      });
    return renewing;
  };

  const expire = async () => {
    await manager.removeUser().catch(() => undefined);
    set("expired", null);
  };

  const loaded = (u: OidcUser) => {
    decided = true;
    set("signed-in", u);
    for (const l of renewedListeners) l();
  };
  const renewFailed = () => void expire();
  const signedOut = () => set("signed-out", null);
  manager.events.addUserLoaded(loaded);
  manager.events.addSilentRenewError(renewFailed);
  manager.events.addUserSignedOut(signedOut);

  // A sign-in that lands meanwhile (the callback) has already moved the session on.
  const settle = (status: SessionStatus, u: OidcUser | null) => {
    if (decided) return;
    decided = true;
    set(status, u);
  };
  void manager
    .getUser()
    .then(async (stored) => {
      if (stored && isUsable(stored)) return settle("signed-in", stored);
      if (stored?.refresh_token) {
        try {
          return settle("signed-in", await renew());
        } catch {
          await manager.removeUser().catch(() => undefined);
          return settle("expired", null);
        }
      }
      settle("signed-out", null);
    })
    .catch(() => settle("signed-out", null));

  return {
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onTokenRenewed(listener) {
      renewedListeners.add(listener);
      return () => void renewedListeners.delete(listener);
    },
    async getAccessToken(minSeconds = 15) {
      const current = await manager.getUser();
      if (current && isUsable(current) && (current.expires_in ?? 0) > minSeconds)
        return current.access_token;
      try {
        return (await renew()).access_token;
      } catch (err) {
        await expire();
        throw err;
      }
    },
    async signIn(returnTo = "/") {
      await manager.signinRedirect({ state: { returnTo: safeReturnTo(returnTo) } });
    },
    async signOut() {
      const current = await manager.getUser();
      if (current?.id_token) return manager.signoutRedirect({ id_token_hint: current.id_token });
      await manager.removeUser();
      set("signed-out", null);
    },
    completeSignIn() {
      exchange ??= manager.signinRedirectCallback().then(
        (u) => {
          decided = true;
          set("signed-in", u);
          return safeReturnTo((u.state as { returnTo?: unknown } | undefined)?.returnTo);
        },
        (err: unknown) => {
          exchange = null;
          throw err;
        },
      );
      return exchange;
    },
    dispose() {
      manager.events.removeUserLoaded(loaded);
      manager.events.removeSilentRenewError(renewFailed);
      manager.events.removeUserSignedOut(signedOut);
      listeners.clear();
      renewedListeners.clear();
    },
  };
}
