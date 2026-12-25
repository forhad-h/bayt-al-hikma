/**
 * A stand-in OIDC provider for tests: signs access tokens shaped like Keycloak's
 * with a key that the matching verifier trusts. Not for production.
 */
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { createTokenVerifier, type TokenVerifier } from "./index.js";

export interface TestTokenOptions {
  sub?: string;
  username?: string;
  givenName?: string;
  familyName?: string;
  email?: string;
  /** Realm roles (`realm_access.roles`). */
  roles?: string[];
  audience?: string | string[];
  /** Seconds until expiry; negative for an already expired token. */
  ttlSec?: number;
  /** Claims to add or override. */
  extra?: JWTPayload;
}

export interface TestIssuer {
  issuer: string;
  token(opts?: TestTokenOptions): Promise<string>;
  verifier(audience: string | string[]): TokenVerifier;
  /** The public key set, for a server that loads keys itself. */
  jwks: { keys: Record<string, unknown>[] };
}

export async function createTestIssuer(
  issuer = "http://oidc.test/realms/test",
  defaultAudience: string | string[] = "test-api",
): Promise<TestIssuer> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const keySet = createLocalJWKSet({ keys: [jwk] });
  return {
    issuer,
    jwks: { keys: [jwk] },
    verifier: (audience) =>
      createTokenVerifier({ issuer, audience, jwks: keySet, clockToleranceSec: 0 }),
    async token(opts = {}) {
      const now = Math.floor(Date.now() / 1000);
      const given = opts.givenName ?? "Amira";
      const family = opts.familyName ?? "Haddad";
      const username = opts.username ?? "amira";
      return new SignJWT({
        typ: "Bearer",
        preferred_username: username,
        given_name: given,
        family_name: family,
        name: `${given} ${family}`,
        email: opts.email ?? `${username}@example.test`,
        realm_access: { roles: opts.roles ?? ["operator"] },
        ...opts.extra,
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-key", typ: "JWT" })
        .setIssuer(issuer)
        .setSubject(opts.sub ?? `user-${username}`)
        .setAudience(opts.audience ?? defaultAudience)
        .setIssuedAt(now)
        .setExpirationTime(now + (opts.ttlSec ?? 300))
        .sign(privateKey);
    },
  };
}
