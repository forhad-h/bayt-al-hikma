/**
 * Sign-in on a long-lived connection (a WebSocket feed), where a browser can't send
 * an `Authorization` header. The client sends its access token in a first message,
 * and again whenever it renews it; the server keeps the caller until the token
 * expires. From Ibn Majid's live map feed; framework-free, one per connection.
 *
 * Modes: `off` takes no tokens; `optional` takes a token when sent (to know who is
 * watching) and lets anonymous callers stay; `required` closes a connection that
 * hasn't signed in within `signInWithinMs`, and one whose token expired without a
 * renewal. Close codes follow HTTP: 4401 for not signed in, 4403 for a missing role.
 */
import { AuthError, hasAnyRole, type Identity, type TokenVerifier } from "./index.js";

export type SocketAuthMode = "off" | "optional" | "required";

/** WebSocket close codes (4000-4999 are the application's). */
export const SocketCloseCodes = { unauthorized: 4401, forbidden: 4403 } as const;

export interface SocketAuthOptions {
  mode: SocketAuthMode;
  /** Needed unless `mode` is off. */
  verifier?: TokenVerifier;
  /** A caller needs one of these roles (default: any signed-in caller). */
  roles?: readonly string[];
  /** In `required` mode, how long a connection may stay without signing in (ms, default 10 s). */
  signInWithinMs?: number;
  /** Ends the connection; called at most once. */
  close(code: number, reason: string): void;
  now?: () => number;
}

export type SignInResult =
  | { ok: true; identity: Identity }
  | {
      ok: false;
      error: "off" | "missing" | "invalid" | "expired" | "unavailable" | "forbidden";
      detail: string;
    };

/** The longest a timer can wait (about 24.8 days); later expiries are re-checked then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class SocketAuth {
  /** The signed-in caller, or null. */
  identity: Identity | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly opts: SocketAuthOptions) {
    if (opts.mode !== "off" && !opts.verifier)
      throw new Error(`socket sign-in (${opts.mode}) needs a token verifier`);
    this.now = opts.now ?? Date.now;
  }

  get mode(): SocketAuthMode {
    return this.opts.mode;
  }

  /** Whether the connection may receive data now. */
  get allowed(): boolean {
    return this.opts.mode !== "required" || this.identity !== null;
  }

  /** Call when the connection opens: in `required` mode the sign-in clock starts. */
  start(): void {
    if (this.opts.mode !== "required") return;
    const within = this.opts.signInWithinMs ?? 10_000;
    this.arm(within, () => {
      if (!this.identity)
        this.close(SocketCloseCodes.unauthorized, `sign in within ${Math.round(within / 1000)} s`);
    });
  }

  /** Checks a token sent by the client; a valid one replaces the caller and moves the expiry. */
  async signIn(token: string | null | undefined): Promise<SignInResult> {
    if (this.opts.mode === "off" || !this.opts.verifier)
      return { ok: false, error: "off", detail: "this feed takes no sign-in" };
    let identity: Identity;
    try {
      identity = await this.opts.verifier.verify(token ?? null);
    } catch (err) {
      const e = err instanceof AuthError ? err : new AuthError("unavailable", String(err));
      return { ok: false, error: e.code, detail: e.message };
    }
    if (this.closed) return { ok: false, error: "invalid", detail: "connection closed" };
    const roles = this.opts.roles ?? [];
    if (roles.length > 0 && !hasAnyRole(identity, roles)) {
      const detail = `needs one of the roles ${roles.join(", ")}`;
      if (this.opts.mode === "required") this.close(SocketCloseCodes.forbidden, detail);
      return { ok: false, error: "forbidden", detail };
    }
    this.identity = identity;
    this.armExpiry(identity);
    return { ok: true, identity };
  }

  /** Call when the connection closes. */
  stop(): void {
    this.closed = true;
    this.clear();
  }

  private armExpiry(identity: Identity): void {
    this.arm(identity.expiresAt - this.now(), () => {
      if (this.identity !== identity) return;
      if (identity.expiresAt > this.now()) return this.armExpiry(identity);
      this.identity = null;
      if (this.opts.mode === "required") this.close(SocketCloseCodes.unauthorized, "token expired");
    });
  }

  private arm(ms: number, fn: () => void): void {
    this.clear();
    this.timer = setTimeout(fn, Math.max(0, Math.min(ms, MAX_TIMER_MS)));
    (this.timer as { unref?: () => void }).unref?.();
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.clear();
    this.opts.close(code, reason);
  }
}
