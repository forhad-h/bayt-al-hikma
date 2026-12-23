/**
 * Ed25519 signatures on position events, for edge devices that sign each fix and
 * the services that verify them (Ibn Majid plan 11; any platform that takes
 * fixes from devices it doesn't fully trust).
 *
 * A signature covers the event's canonical bytes: its fields except `signature`
 * and `schema_version`, with `ts` as UTC milliseconds (`2026-12-23T10:00:00.000Z`),
 * absent and null optional fields left out, and keys sorted at every level. So a
 * signature still verifies after the event travels as v1 JSON or v2 Protobuf, both
 * of which keep exactly that information.
 *
 * The signature is stored in the event's `signature` field as `ed25519:<base64>`.
 * Keys: a public key is its raw 32 bytes in base64; a private key is PKCS #8 DER in
 * base64. Uses Web Crypto (`globalThis.crypto.subtle`), so it runs in Node 22+,
 * Deno and current browsers, with no dependency.
 */
import type { PositionEvent } from "../contracts/position.js";

export const SIGNATURE_PREFIX = "ed25519:";

const ALG = { name: "Ed25519" } as const;
const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("Web Crypto (crypto.subtle) is not available");
  return s;
};

const toB64 = (bytes: ArrayBuffer | Uint8Array): string => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
};
const fromB64 = (b64: string): Uint8Array<ArrayBuffer> => {
  const s = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/** The bytes a signature covers (see the module comment). */
export function canonicalPositionBytes(event: PositionEvent): Uint8Array<ArrayBuffer> {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(event)) {
    if (k === "signature" || k === "schema_version" || v === null || v === undefined) continue;
    body[k] = k === "ts" ? new Date(v as string).toISOString() : v;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(sortKeys(body)));
  return new Uint8Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
}

export interface SigningKeyPair {
  /** Raw 32-byte public key, base64. */
  readonly publicKey: string;
  /** PKCS #8 private key, base64. */
  readonly privateKey: string;
}

export async function generateSigningKeyPair(): Promise<SigningKeyPair> {
  const pair = (await subtle().generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: toB64(await subtle().exportKey("raw", pair.publicKey)),
    privateKey: toB64(await subtle().exportKey("pkcs8", pair.privateKey)),
  };
}

/** Imports a base64 PKCS #8 private key once, for signing many events. */
export async function importSigningKey(privateKey: string): Promise<CryptoKey> {
  return subtle().importKey("pkcs8", fromB64(privateKey), ALG, false, ["sign"]);
}

/** Imports a base64 raw public key once, for verifying many events. */
export async function importVerifyKey(publicKey: string): Promise<CryptoKey> {
  const raw = fromB64(publicKey);
  if (raw.length !== 32) throw new Error("an Ed25519 public key is 32 bytes");
  return subtle().importKey("raw", raw, ALG, false, ["verify"]);
}

/** The event with its `signature` set. */
export async function signPositionEvent<E extends PositionEvent>(
  event: E,
  key: CryptoKey,
): Promise<E & { signature: string }> {
  const sig = await subtle().sign(ALG, key, canonicalPositionBytes(event));
  return { ...event, signature: SIGNATURE_PREFIX + toB64(sig) };
}

/** Whether the event's `signature` is a valid signature by this key. False when it has none. */
export async function verifyPositionEvent(event: PositionEvent, key: CryptoKey): Promise<boolean> {
  const s = event.signature;
  if (typeof s !== "string" || !s.startsWith(SIGNATURE_PREFIX)) return false;
  let sig: Uint8Array<ArrayBuffer>;
  try {
    sig = fromB64(s.slice(SIGNATURE_PREFIX.length));
  } catch {
    return false;
  }
  if (sig.length !== 64) return false;
  return subtle().verify(ALG, key, sig, canonicalPositionBytes(event));
}
