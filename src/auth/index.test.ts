import { describe, expect, it } from "vitest";
import { AuthError, bearerToken, hasAnyRole, identityFromClaims } from "./index.js";
import { createTestIssuer } from "./testing.js";

describe("token verifier", async () => {
  const issuer = await createTestIssuer();
  const verifier = issuer.verifier("test-api");

  const rejects = async (token: string | null, code: AuthError["code"]) => {
    const err = await verifier.verify(token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).code).toBe(code);
  };

  it("accepts a signed access token and returns the caller", async () => {
    const id = await verifier.verify(
      await issuer.token({
        sub: "u1",
        username: "bilal",
        givenName: "Bilal",
        familyName: "Qureshi",
      }),
    );
    expect(id).toMatchObject({
      sub: "u1",
      username: "bilal",
      name: "Bilal Qureshi",
      email: "bilal@example.test",
      roles: ["operator"],
    });
    expect(id.expiresAt).toBeGreaterThan(Date.now());
    expect(id.claims.iss).toBe(issuer.issuer);
  });

  it("rejects missing, expired, wrong-audience, non-access and tampered tokens", async () => {
    await rejects(null, "missing");
    await rejects(await issuer.token({ ttlSec: -60 }), "expired");
    await rejects(await issuer.token({ audience: "other-api" }), "invalid");
    await rejects(await issuer.token({ extra: { typ: "ID" } }), "invalid");
    const [h, p, s] = (await issuer.token()).split(".");
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(p!, "base64url").toString()),
        sub: "someone-else",
      }),
    ).toString("base64url");
    await rejects(`${h}.${forged}.${s}`, "invalid");
  });

  it("rejects tokens from another issuer, even with the same key id", async () => {
    const other = await createTestIssuer("http://evil.test/realms/test");
    await rejects(await other.token(), "invalid");
  });

  it("accepts any of several audiences", async () => {
    const both = issuer.verifier(["test-api", "test-web"]);
    expect((await both.verify(await issuer.token({ audience: "test-web" }))).username).toBe(
      "amira",
    );
  });
});

describe("identityFromClaims", () => {
  it("reads roles from Keycloak realm and client roles and from roles or groups claims", () => {
    const id = identityFromClaims(
      {
        sub: "a",
        exp: 1,
        realm_access: { roles: ["viewer"] },
        resource_access: { "test-api": { roles: ["dispatcher"] }, other: { roles: ["x"] } },
        roles: "admin",
        groups: ["ops", " "],
      },
      ["test-api"],
    );
    expect(id.roles.sort()).toEqual(["admin", "dispatcher", "ops", "viewer"]);
  });

  it("falls back from name to given and family name to username", () => {
    expect(
      identityFromClaims({ sub: "a", exp: 1, given_name: "Chen", family_name: "Wei" }).name,
    ).toBe("Chen Wei");
    expect(identityFromClaims({ sub: "a", exp: 1, preferred_username: "dana" }).name).toBe("dana");
    expect(() => identityFromClaims({ exp: 1 })).toThrow();
    expect(() => identityFromClaims({ sub: "a" })).toThrow();
  });
});

describe("helpers", () => {
  it("reads bearer headers", () => {
    expect(bearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(bearerToken("bearer  x ")).toBe("x");
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });

  it("checks roles", () => {
    const id = identityFromClaims({ sub: "a", exp: 1, roles: ["dispatcher"] });
    expect(hasAnyRole(id, ["dispatcher", "admin"])).toBe(true);
    expect(hasAnyRole(id, ["admin"])).toBe(false);
    expect(hasAnyRole(id, [])).toBe(true);
  });
});
