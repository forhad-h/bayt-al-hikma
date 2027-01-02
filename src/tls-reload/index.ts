/**
 * Certificates replaced without a restart. A TLS server reads its key,
 * certificate and CA once, at start; to rotate them it has to restart, which drops
 * every connection. `watchTlsFiles` reads the files every `intervalMs` and, when
 * they have changed and make a usable set (the key matches the certificate, the
 * CA parses, Node builds a context from them), hands the new set to `onChange`.
 * `keepServerTlsCurrent` does that for a Node TLS or HTTPS server with
 * `setSecureContext`: new connections get the new certificate, and open ones carry
 * on with the one they started with. It also gives the server new session ticket
 * keys, so a client can't resume a session made before the change: ticket keys
 * given to the server (`ticketKeys`, as replicas sharing them have) outlive
 * `setSecureContext`, and a resumed session skips the certificates, so the client
 * would still see the old certificate and the server wouldn't check the client's
 * against a new CA.
 *
 * Made for Kubernetes Secret volumes, which the kubelet updates in place (all
 * files at once) a minute or so after the Secret changes, but it works for any
 * writer: a set caught half-written (a new certificate beside the old key) is
 * reported through `onError` and not used, and the next read after the writer
 * finishes picks it up. The CA file may hold more than one certificate, so during
 * a CA rollover it can trust the old CA and the new one together.
 */
import { createHash, createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createSecureContext } from "node:tls";

export interface TlsFiles {
  /** The private key (PEM). */
  readonly key: string;
  /** The certificate (PEM), optionally followed by its chain. */
  readonly cert: string;
  /** CA certificates (PEM) to verify clients or peers with, if any. */
  readonly ca?: string;
}

/** PEM bytes (Buffers from `readTlsMaterial`; typed as Uint8Array so consumers need no Node types). */
export interface TlsMaterial {
  key: Uint8Array;
  cert: Uint8Array;
  ca?: Uint8Array;
}

/** Options for a TLS context, as Node's `tls.SecureContextOptions` takes them (e.g. `minVersion`). */
export interface ContextOptions {
  minVersion?: string;
  maxVersion?: string;
  ciphers?: string;
  [option: string]: unknown;
}

export interface CertificateInfo {
  /** SHA-256 fingerprint of the certificate (colon-separated hex, as Node gives it). */
  fingerprint256: string;
  subject: string;
  validFrom: string;
  validTo: string;
  /** How many certificates the CA file holds (0 without one). */
  caCount: number;
}

export async function readTlsMaterial(files: TlsFiles): Promise<TlsMaterial> {
  const [key, cert, ca] = await Promise.all([
    readFile(files.key),
    readFile(files.cert),
    files.ca === undefined ? Promise.resolve(undefined) : readFile(files.ca),
  ]);
  return ca === undefined ? { key, cert } : { key, cert, ca };
}

const PEM_CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * Checks that the material can serve TLS: the certificate and every CA parse, the
 * key is the certificate's, and Node builds a context from them. Throws an Error
 * saying what is wrong; returns the certificate's details.
 */
export function checkTlsMaterial(material: TlsMaterial): CertificateInfo {
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(material.cert);
  } catch (err) {
    throw new Error(`the certificate doesn't parse: ${(err as Error).message}`);
  }
  let key;
  try {
    key = createPrivateKey(Buffer.from(material.key));
  } catch (err) {
    throw new Error(`the key doesn't parse: ${(err as Error).message}`);
  }
  if (!leaf.checkPrivateKey(key))
    throw new Error(`the key isn't the certificate's (${leaf.subject})`);
  let caCount = 0;
  if (material.ca) {
    const pems = new TextDecoder().decode(material.ca).match(PEM_CERT) ?? [];
    if (pems.length === 0) throw new Error("the CA file holds no certificate");
    for (const pem of pems) {
      try {
        new X509Certificate(pem);
      } catch (err) {
        throw new Error(`a CA certificate doesn't parse: ${(err as Error).message}`);
      }
    }
    caCount = pems.length;
  }
  try {
    createSecureContext(nodeMaterial(material));
  } catch (err) {
    throw new Error(`Node can't build a TLS context from them: ${(err as Error).message}`);
  }
  return {
    fingerprint256: leaf.fingerprint256,
    subject: leaf.subject,
    validFrom: leaf.validFrom,
    validTo: leaf.validTo,
    caCount,
  };
}

function nodeMaterial(m: TlsMaterial): { key: Buffer; cert: Buffer; ca?: Buffer } {
  const out = { key: Buffer.from(m.key), cert: Buffer.from(m.cert) };
  return m.ca ? { ...out, ca: Buffer.from(m.ca) } : out;
}

function digest(material: TlsMaterial): string {
  const h = createHash("sha256");
  for (const part of [material.key, material.cert, material.ca ?? new Uint8Array()]) {
    h.update(String(part.length)).update(":").update(part);
  }
  return h.digest("hex");
}

export interface TlsWatchOptions {
  readonly files: TlsFiles;
  /** How often to read the files (default 10 s). */
  readonly intervalMs?: number;
  /**
   * The material in use now, so the first read doesn't count as a change. Without
   * it the first read is taken as the starting point, not handed to `onChange`.
   */
  readonly initial?: TlsMaterial;
  /** A new, usable set. A throw or rejection goes to `onError`, and the set is tried again on the next read. */
  readonly onChange: (material: TlsMaterial, info: CertificateInfo) => void | Promise<void>;
  /** A read that failed, or a set that can't be used (once per distinct set). */
  readonly onError?: (error: Error) => void;
}

export interface TlsWatcher {
  /** Reads the files now; true when a new set was handed to `onChange`. */
  check(): Promise<boolean>;
  stop(): void;
}

export function watchTlsFiles(options: TlsWatchOptions): TlsWatcher {
  let current = options.initial ? digest(options.initial) : undefined;
  let lastBad: string | undefined;
  let running: Promise<boolean> | undefined;
  const report = (err: unknown) =>
    options.onError?.(err instanceof Error ? err : new Error(String(err)));

  const once = async (): Promise<boolean> => {
    let material: TlsMaterial;
    try {
      material = await readTlsMaterial(options.files);
    } catch (err) {
      report(err);
      return false;
    }
    const d = digest(material);
    if (current === undefined) {
      current = d;
      return false;
    }
    if (d === current || d === lastBad) return false;
    let info: CertificateInfo;
    try {
      info = checkTlsMaterial(material);
    } catch (err) {
      lastBad = d;
      report(err);
      return false;
    }
    try {
      await options.onChange(material, info);
    } catch (err) {
      report(err);
      return false;
    }
    current = d;
    lastBad = undefined;
    return true;
  };
  // One read at a time: a slow onChange never overlaps the next tick.
  const check = () => (running ??= once().finally(() => (running = undefined)));
  const timer = setInterval(() => void check(), options.intervalMs ?? 10_000);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}

/** A Node TLS or HTTPS server (`tls.Server`, `https.Server`). */
export interface SecureContextHolder {
  // Node's own option type, which this module doesn't name so that consumers need
  // no Node types; it gets Buffers for key, cert and ca, plus contextOptions.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setSecureContext(options: any): void;
}

export interface KeepServerTlsCurrentOptions extends Omit<TlsWatchOptions, "onChange"> {
  /** Context options that aren't in the files and must carry over, e.g. `minVersion`. */
  readonly contextOptions?: ContextOptions;
  /** After the server took the new set. */
  readonly onReload?: (info: CertificateInfo) => void;
  /**
   * Keep the server's ticket keys, so clients may resume sessions made before a
   * change (default false: new keys, and every client makes a full handshake with
   * the new set; replicas that share ticket keys then stop sharing them).
   */
  readonly keepSessions?: boolean;
}

/**
 * Keeps a running server on the files' current set: each usable change goes to
 * `server.setSecureContext`, for the connections that come after it. Server
 * options that aren't part of a context (`requestCert`, `rejectUnauthorized`)
 * stay as the server was made.
 */
export function keepServerTlsCurrent(
  server: SecureContextHolder,
  options: KeepServerTlsCurrentOptions,
): TlsWatcher {
  return watchTlsFiles({
    ...options,
    onChange: (material, info) => {
      server.setSecureContext({
        ...options.contextOptions,
        ...nodeMaterial(material),
        ...(options.keepSessions ? {} : { ticketKeys: randomBytes(48) }),
      });
      options.onReload?.(info);
    },
  });
}
