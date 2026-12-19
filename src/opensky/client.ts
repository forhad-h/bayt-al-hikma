/**
 * HTTP client for OpenSky's `/states/all`: anonymous by default, OAuth2
 * client credentials when configured (OpenSky accepts no other login).
 *
 * Built from al-Idrisi's worker client (Plan 04), with Nizam al-Mulk's
 * per-call abort signal and Ibn Majid's user agent. The client reports what
 * happened; it never retries on its own except once after a 401 with a fresh
 * token. Pacing and backoff are the caller's call (see `credits.ts` and
 * `backoff.ts`).
 */
import type { OpenSkyBox } from "../geo/index.js";
import { parseStatesResponse, type StatesResponse } from "./state-vector.js";

export const OPENSKY_API_URL = "https://opensky-network.org/api";
export const OPENSKY_TOKEN_URL =
  "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface OpenSkyCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Thrown for failures that produce no usable HTTP answer: network, timeout, unreadable body, token errors. */
export class OpenSkyError extends Error {
  override readonly name: string = "OpenSkyError";
  constructor(
    message: string,
    /** HTTP status when there was one. */
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** OpenSky answered 429. Thrown only by {@link OpenSkyClient.fetchStatesOrThrow}. */
export class OpenSkyRateLimitedError extends OpenSkyError {
  override readonly name = "OpenSkyRateLimitedError";
  constructor(
    /** Seconds OpenSky asked us to wait, when it said. */
    readonly retryAfterSeconds: number | null,
  ) {
    super(
      `OpenSky rate limit reached${retryAfterSeconds === null ? "" : `; retry after ${retryAfterSeconds}s`}`,
      429,
    );
  }
}

export type FetchStatesResult =
  | {
      readonly kind: "ok";
      readonly status: number;
      readonly response: StatesResponse;
      /** `X-Rate-Limit-Remaining`: credits left today, when OpenSky sends it. */
      readonly rateLimitRemaining: number | null;
    }
  | {
      readonly kind: "rate_limited";
      readonly status: 429;
      /** `X-Rate-Limit-Retry-After-Seconds`, when sent. */
      readonly retryAfterSeconds: number | null;
      readonly rateLimitRemaining: number | null;
    }
  | {
      readonly kind: "http_error";
      readonly status: number;
      /** First 200 characters of the body, for the log line. */
      readonly detail: string;
    };

export interface OpenSkyClientOptions {
  /** Default {@link OPENSKY_API_URL}. */
  readonly apiUrl?: string;
  /** Default {@link OPENSKY_TOKEN_URL}. */
  readonly tokenUrl?: string;
  /** Per-request timeout; default 20 s. */
  readonly timeoutMs?: number;
  /** Without credentials the client is anonymous. */
  readonly credentials?: OpenSkyCredentials | null;
  /** Sent as `user-agent` when set, e.g. `idrisi-platform/0.1 (worker)`. */
  readonly userAgent?: string;
  /** Ask for the aircraft category (state vector index 17). */
  readonly extended?: boolean;
  readonly fetch?: FetchFn;
  /** Clock for token expiry (tests). */
  readonly now?: () => number;
}

export interface FetchStatesOptions {
  /** Abort the request (and a token request it waits on) early. */
  readonly signal?: AbortSignal;
}

/** Refresh a token this long before OpenSky says it expires. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 20_000;

function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

async function bodySnippet(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 200);
  } catch {
    return "";
  }
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * Fetches and caches an OAuth2 access token (client credentials grant).
 * Concurrent callers share one request.
 */
export class TokenProvider {
  private token: { value: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly tokenUrl: string,
    private readonly credentials: OpenSkyCredentials,
    private readonly fetchFn: FetchFn,
    private readonly timeoutMs: number,
    private readonly now: () => number,
  ) {}

  /** Drops the cached token, so the next call fetches a new one. */
  invalidate(): void {
    this.token = undefined;
  }

  async get(signal?: AbortSignal): Promise<string> {
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    this.pending ??= this.request(signal).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async request(signal?: AbortSignal): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchFn(this.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.credentials.clientId,
          client_secret: this.credentials.clientSecret,
        }).toString(),
        signal: requestSignal(this.timeoutMs, signal),
      });
    } catch (error) {
      throw new OpenSkyError(
        `OpenSky token request failed: ${(error as Error).message}`,
        undefined,
        { cause: error },
      );
    }
    if (!response.ok) {
      await bodySnippet(response);
      throw new OpenSkyError(
        `OpenSky token request answered ${response.status} (check the client id and secret)`,
        response.status,
      );
    }
    const body = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
    } | null;
    if (typeof body?.access_token !== "string" || body.access_token === "") {
      throw new OpenSkyError("OpenSky token response has no access_token", response.status);
    }
    // OpenSky documents 30-minute tokens; trust expires_in when present.
    const lifetimeMs = typeof body.expires_in === "number" ? body.expires_in * 1000 : 30 * 60_000;
    this.token = {
      value: body.access_token,
      expiresAt: this.now() + Math.max(0, lifetimeMs - TOKEN_EXPIRY_MARGIN_MS),
    };
    return body.access_token;
  }
}

export class OpenSkyClient {
  private readonly fetchFn: FetchFn;
  private readonly tokens: TokenProvider | undefined;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  /** Credits left today, from the last `X-Rate-Limit-Remaining` header seen. */
  remainingCredits: number | null = null;

  constructor(private readonly options: OpenSkyClientOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.apiUrl = (options.apiUrl ?? OPENSKY_API_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const { credentials } = options;
    this.tokens =
      credentials && credentials.clientId && credentials.clientSecret
        ? new TokenProvider(
            options.tokenUrl ?? OPENSKY_TOKEN_URL,
            credentials,
            this.fetchFn,
            this.timeoutMs,
            options.now ?? Date.now,
          )
        : undefined;
  }

  /** `"oauth2"` with credentials, else `"anonymous"`. */
  get auth(): "oauth2" | "anonymous" {
    return this.tokens ? "oauth2" : "anonymous";
  }

  /** The request URL for a box, or for the whole world when `box` is null. */
  statesUrl(box: OpenSkyBox | null): string {
    const params = new URLSearchParams();
    if (box) {
      params.set("lamin", String(box.lamin));
      params.set("lomin", String(box.lomin));
      params.set("lamax", String(box.lamax));
      params.set("lomax", String(box.lomax));
    }
    if (this.options.extended) params.set("extended", "1");
    const query = params.toString();
    return `${this.apiUrl}/states/all${query ? `?${query}` : ""}`;
  }

  /** One `/states/all` call. Throws {@link OpenSkyError} only when there is no usable HTTP answer. */
  async fetchStates(
    box: OpenSkyBox | null,
    options: FetchStatesOptions = {},
  ): Promise<FetchStatesResult> {
    let response = await this.get(box, options.signal);
    if (response.status === 401 && this.tokens) {
      // Expired or revoked token: one retry with a fresh one.
      await bodySnippet(response);
      this.tokens.invalidate();
      response = await this.get(box, options.signal);
    }

    const rateLimitRemaining = headerNumber(response.headers, "x-rate-limit-remaining");
    if (rateLimitRemaining !== null) this.remainingCredits = rateLimitRemaining;
    if (response.status === 429) {
      await bodySnippet(response);
      return {
        kind: "rate_limited",
        status: 429,
        retryAfterSeconds: headerNumber(response.headers, "x-rate-limit-retry-after-seconds"),
        rateLimitRemaining,
      };
    }
    if (!response.ok) {
      return { kind: "http_error", status: response.status, detail: await bodySnippet(response) };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new OpenSkyError("OpenSky answered with a body that is not JSON", response.status, {
        cause: error,
      });
    }
    try {
      return {
        kind: "ok",
        status: response.status,
        response: parseStatesResponse(body),
        rateLimitRemaining,
      };
    } catch (error) {
      throw new OpenSkyError((error as Error).message, response.status, { cause: error });
    }
  }

  /**
   * Like {@link fetchStates}, for callers that prefer exceptions: returns the
   * response, throws {@link OpenSkyRateLimitedError} on 429 and
   * {@link OpenSkyError} (with `status`) on any other error answer.
   */
  async fetchStatesOrThrow(
    box: OpenSkyBox | null,
    options: FetchStatesOptions = {},
  ): Promise<StatesResponse> {
    const result = await this.fetchStates(box, options);
    switch (result.kind) {
      case "ok":
        return result.response;
      case "rate_limited":
        throw new OpenSkyRateLimitedError(result.retryAfterSeconds);
      case "http_error":
        throw new OpenSkyError(
          `OpenSky states request answered ${result.status}${result.detail ? `: ${result.detail}` : ""}`,
          result.status,
        );
    }
  }

  private async get(box: OpenSkyBox | null, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.options.userAgent) headers["user-agent"] = this.options.userAgent;
    if (this.tokens) headers["authorization"] = `Bearer ${await this.tokens.get(signal)}`;
    try {
      return await this.fetchFn(this.statesUrl(box), {
        headers,
        signal: requestSignal(this.timeoutMs, signal),
      });
    } catch (error) {
      throw new OpenSkyError(`OpenSky request failed: ${(error as Error).message}`, undefined, {
        cause: error,
      });
    }
  }
}
