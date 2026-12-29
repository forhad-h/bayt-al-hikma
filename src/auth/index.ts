/**
 * OIDC access tokens: who is calling an API. From Nizam al-Mulk's operator
 * sign-in (its `packages/auth`, verified against Keycloak), made general so every
 * platform checks tokens the same way: any OIDC provider (Keycloak, Auth0, Entra
 * ID, Cognito...), roles from the usual claims, and the raw claims kept for a
 * platform's own attributes (Nizam's clearance, regions, need to know).
 *
 * Needs the `jose` peer dependency.
 */
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

/** Who is calling, taken from a verified access token. */
export interface Identity {
  /** The provider's user id: stable for the life of the account. */
  sub: string;
  /** `preferred_username`, else the subject. */
  username: string;
  /** Display name (`name`, else given and family names, else the username). */
  name: string;
  email: string | null;
  /**
   * Roles from Keycloak's `realm_access.roles` and `resource_access[audience].roles`,
   * and from a plain `roles` or `groups` claim (Auth0, Entra ID, Cognito).
   */
  roles: string[];
  /** When the token stops being valid, in epoch milliseconds. */
  expiresAt: number;
  /** Every claim, for attributes a platform reads itself. */
  claims: JWTPayload;
}

const strings = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? [v] : [])
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.trim());

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

/** Reads an identity from verified claims; `audiences` picks Keycloak client roles. */
export function identityFromClaims(
  claims: JWTPayload,
  audiences: readonly string[] = [],
): Identity {
  const sub = str(claims.sub);
  if (!sub) throw new Error("token has no subject");
  if (typeof claims.exp !== "number") throw new Error("token has no expiry");
  const username = str(claims.preferred_username) ?? sub;
  const fullName = [str(claims.given_name), str(claims.family_name)].filter(Boolean).join(" ");
  const realm = claims.realm_access as { roles?: unknown } | undefined;
  const resource = (claims.resource_access ?? {}) as Record<
    string,
    { roles?: unknown } | undefined
  >;
  const roles = new Set([
    ...strings(realm?.roles),
    ...audiences.flatMap((a) => strings(resource[a]?.roles)),
    ...strings(claims.roles),
    ...strings(claims.groups),
  ]);
  return {
    sub,
    username,
    name: (str(claims.name) ?? fullName) || username,
    email: str(claims.email) ?? null,
    roles: [...roles],
    expiresAt: claims.exp * 1000,
    claims,
  };
}

export type AuthErrorCode = "missing" | "invalid" | "expired" | "unavailable";

/** Why a token was refused: `missing`, `invalid` and `expired` are the caller's (401); `unavailable` is ours (503). */
export class AuthError extends Error {
  constructor(
    readonly code: AuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export interface TokenVerifierOptions {
  /** OIDC issuer, e.g. http://localhost:8080/realms/majid. */
  issuer: string;
  /** This service's audience; the token's `aud` must include it. */
  audience: string | string[];
  /** Signing keys. Defaults to the issuer's published JWKS, found through OIDC discovery. */
  jwks?: JWTVerifyGetKey;
  /** Allowed clock skew, seconds (default 5). */
  clockToleranceSec?: number;
}

export interface TokenVerifier {
  readonly issuer: string;
  /** Resolves to the caller's identity, or rejects with an AuthError. */
  verify(token: string | null | undefined): Promise<Identity>;
}

/** Finds the issuer's key set through OIDC discovery, once; retried on the next call if it fails. */
export function discoveredJwks(issuer: string): JWTVerifyGetKey {
  let keys: Promise<JWTVerifyGetKey> | null = null;
  const load = async (): Promise<JWTVerifyGetKey> => {
    const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`OIDC discovery returned ${res.status}`);
    const { jwks_uri } = (await res.json()) as { jwks_uri?: string };
    if (!jwks_uri) throw new Error("OIDC discovery has no jwks_uri");
    return createRemoteJWKSet(new URL(jwks_uri));
  };
  return async (header, token) => {
    keys ??= load().catch((err: unknown) => {
      keys = null;
      throw err;
    });
    return (await keys)(header, token);
  };
}

/**
 * Checks access tokens: signature (RS256, PS256 or ES256 from the issuer's
 * keys), issuer, audience, expiry, and that it is an access token (Keycloak's
 * `typ: Bearer`; ID and refresh tokens are refused).
 */
export function createTokenVerifier(opts: TokenVerifierOptions): TokenVerifier {
  const jwks = opts.jwks ?? discoveredJwks(opts.issuer);
  const audiences = Array.isArray(opts.audience) ? opts.audience : [opts.audience];
  return {
    issuer: opts.issuer,
    async verify(token) {
      if (!token) throw new AuthError("missing", "no access token");
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer: opts.issuer,
          audience: audiences,
          algorithms: ["RS256", "PS256", "ES256"],
          requiredClaims: ["exp", "sub"],
          clockTolerance: opts.clockToleranceSec ?? 5,
        });
        if (payload.typ !== undefined && payload.typ !== "Bearer") {
          throw new AuthError("invalid", `not an access token (typ ${String(payload.typ)})`);
        }
        return identityFromClaims(payload, audiences);
      } catch (err) {
        if (err instanceof AuthError) throw err;
        if (err instanceof errors.JWTExpired)
          throw new AuthError("expired", "access token expired");
        if (err instanceof errors.JOSEError)
          throw new AuthError("invalid", `invalid access token: ${err.message}`);
        throw new AuthError(
          "unavailable",
          `cannot check token: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}

/** The token from an `Authorization: Bearer ...` header, if there is one. */
export function bearerToken(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}

/** True when the identity holds at least one of `roles` (any role when `roles` is empty). */
export function hasAnyRole(identity: Identity, roles: readonly string[]): boolean {
  return roles.length === 0 || roles.some((r) => identity.roles.includes(r));
}

export {
  SocketAuth,
  SocketCloseCodes,
  type SignInResult,
  type SocketAuthMode,
  type SocketAuthOptions,
} from "./socket.js";
