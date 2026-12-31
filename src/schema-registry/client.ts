/**
 * A small client for the Confluent schema registry REST API, which Redpanda,
 * Confluent and Apicurio (in compatibility mode) all serve. It covers what a
 * service needs at startup and what CI needs to guard a contract: register,
 * check compatibility, set a subject's compatibility level, fetch by id, and
 * what copying one registry into another needs (list, read and import versions
 * with their ids; see copy.ts).
 * Uses the global `fetch`; no dependencies.
 */
export type SchemaType = "PROTOBUF" | "AVRO" | "JSON";

export type CompatibilityLevel =
  | "NONE"
  | "BACKWARD"
  | "BACKWARD_TRANSITIVE"
  | "FORWARD"
  | "FORWARD_TRANSITIVE"
  | "FULL"
  | "FULL_TRANSITIVE";

export interface SchemaReference {
  readonly name: string;
  readonly subject: string;
  readonly version: number;
}

export interface SchemaInput {
  readonly schema: string;
  readonly schemaType?: SchemaType;
  readonly references?: readonly SchemaReference[];
}

export interface CompatibilityResult {
  readonly compatible: boolean;
  /** The registry's reasons, when it gives them (Redpanda and Confluent with `verbose=true`). */
  readonly messages: readonly string[];
}

/** One registered version of a subject, with the global id it was given. */
export interface SubjectVersion extends SchemaInput {
  readonly subject: string;
  readonly version: number;
  readonly id: number;
}

export type RegistryMode = "READWRITE" | "READONLY" | "IMPORT";

export class SchemaRegistryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The registry's own error code, e.g. 409 for an incompatible schema, 40401 for a missing subject. */
    readonly errorCode?: number,
  ) {
    super(message);
    this.name = "SchemaRegistryError";
  }
}

export interface SchemaRegistryClientOptions {
  /** Base URL, e.g. `http://localhost:18081`. */
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const CONTENT_TYPE = "application/vnd.schemaregistry.v1+json";

/** The default subject for a topic's message values (TopicNameStrategy). */
export const valueSubject = (topic: string): string => `${topic}-value`;

export class SchemaRegistryClient {
  readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: SchemaRegistryClientOptions) {
    this.url = opts.url.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetch ?? fetch;
    this.headers = { Accept: CONTENT_TYPE, "Content-Type": CONTENT_TYPE };
    if (opts.username !== undefined) {
      const token = btoa(`${opts.username}:${opts.password ?? ""}`);
      this.headers.Authorization = `Basic ${token}`;
    }
  }

  /** Registers a schema under a subject (or finds the identical one) and returns its global id. */
  async register(subject: string, input: SchemaInput): Promise<number> {
    const body = await this.request<{ id: number }>(
      "POST",
      `/subjects/${enc(subject)}/versions`,
      toBody(input),
    );
    return body.id;
  }

  /**
   * Checks a schema against a subject's latest version under the subject's
   * compatibility level. A subject with no versions yet is compatible.
   */
  async checkCompatibility(
    subject: string,
    input: SchemaInput,
    version: number | "latest" = "latest",
  ): Promise<CompatibilityResult> {
    try {
      const body = await this.request<{ is_compatible: boolean; messages?: string[] }>(
        "POST",
        `/compatibility/subjects/${enc(subject)}/versions/${version}?verbose=true`,
        toBody(input),
      );
      return { compatible: body.is_compatible, messages: body.messages ?? [] };
    } catch (error) {
      if (error instanceof SchemaRegistryError && error.status === 404)
        return { compatible: true, messages: [] };
      throw error;
    }
  }

  /** Sets the compatibility level of one subject. */
  async setCompatibility(subject: string, level: CompatibilityLevel): Promise<void> {
    await this.request("PUT", `/config/${enc(subject)}`, { compatibility: level });
  }

  /** The compatibility level in force for a subject (its own, else the global default). */
  async getCompatibility(subject: string): Promise<CompatibilityLevel> {
    try {
      const body = await this.request<{ compatibilityLevel: CompatibilityLevel }>(
        "GET",
        `/config/${enc(subject)}?defaultToGlobal=true`,
      );
      return body.compatibilityLevel;
    } catch (error) {
      if (!(error instanceof SchemaRegistryError) || error.status !== 404) throw error;
      const body = await this.request<{ compatibilityLevel: CompatibilityLevel }>("GET", "/config");
      return body.compatibilityLevel;
    }
  }

  /** Fetches a schema by its global id. */
  async getSchemaById(id: number): Promise<SchemaInput> {
    const body = await this.request<{
      schema: string;
      schemaType?: SchemaType;
      references?: SchemaReference[];
    }>("GET", `/schemas/ids/${id}`);
    return {
      schema: body.schema,
      schemaType: body.schemaType ?? "AVRO",
      references: body.references ?? [],
    };
  }

  /** Lists the version numbers registered under a subject (empty when there are none). */
  async listVersions(subject: string): Promise<number[]> {
    try {
      return await this.request<number[]>("GET", `/subjects/${enc(subject)}/versions`);
    } catch (error) {
      if (error instanceof SchemaRegistryError && error.status === 404) return [];
      throw error;
    }
  }

  /** Every subject in the registry. */
  async listSubjects(): Promise<string[]> {
    return this.request<string[]>("GET", "/subjects");
  }

  /** One version of a subject (or its latest), with its global id. */
  async getVersion(
    subject: string,
    version: number | "latest" = "latest",
  ): Promise<SubjectVersion> {
    const body = await this.request<{
      subject: string;
      version: number;
      id: number;
      schema: string;
      schemaType?: SchemaType;
      references?: SchemaReference[];
    }>("GET", `/subjects/${enc(subject)}/versions/${version}`);
    return {
      subject: body.subject,
      version: body.version,
      id: body.id,
      schema: body.schema,
      schemaType: body.schemaType ?? "AVRO",
      references: body.references ?? [],
    };
  }

  /**
   * Finds a schema already registered under a subject, without registering it:
   * its id and version, or undefined when the subject doesn't hold it.
   */
  async lookup(
    subject: string,
    input: SchemaInput,
  ): Promise<{ id: number; version: number } | undefined> {
    try {
      const body = await this.request<{ id: number; version: number }>(
        "POST",
        `/subjects/${enc(subject)}`,
        toBody(input),
      );
      return { id: body.id, version: body.version };
    } catch (error) {
      if (error instanceof SchemaRegistryError && error.status === 404) return undefined;
      throw error;
    }
  }

  /**
   * Registers a schema with the id and version another registry gave it, so
   * records written against either registry carry the same id. Redpanda takes an
   * explicit id as it is; Confluent only with the subject in IMPORT mode
   * (`setMode`). Returns the id the registry kept.
   */
  async importVersion(
    subject: string,
    input: SchemaInput & { id?: number; version: number },
  ): Promise<number> {
    const body = await this.request<{ id: number }>("POST", `/subjects/${enc(subject)}/versions`, {
      ...toBody(input),
      ...(input.id === undefined ? {} : { id: input.id }),
      version: input.version,
    });
    return body.id;
  }

  /**
   * Deletes one version of a subject for good (soft, then permanent, as the
   * registry requires). The schema's id stays resolvable while another subject
   * holds the same schema.
   */
  async deleteVersion(subject: string, version: number): Promise<void> {
    await this.softThenPermanent(`/subjects/${enc(subject)}/versions/${version}`);
  }

  /** Deletes a whole subject for good. */
  async deleteSubject(subject: string): Promise<void> {
    await this.softThenPermanent(`/subjects/${enc(subject)}`);
  }

  /** Removes a subject's own compatibility level, so it follows the global one again. */
  async clearSubjectCompatibility(subject: string): Promise<void> {
    try {
      await this.request("DELETE", `/config/${enc(subject)}`);
    } catch (error) {
      if (!(error instanceof SchemaRegistryError && error.status === 404)) throw error;
    }
  }

  private async softThenPermanent(path: string): Promise<void> {
    try {
      await this.request("DELETE", path);
    } catch (error) {
      // Already soft-deleted (a run cut short): go on to the permanent delete.
      if (!(error instanceof SchemaRegistryError && error.status === 404)) throw error;
    }
    try {
      await this.request("DELETE", `${path}?permanent=true`);
    } catch (error) {
      if (!(error instanceof SchemaRegistryError && error.status === 404)) throw error;
    }
  }

  /** The compatibility level set on this subject itself, or undefined when it follows the global one. */
  async getSubjectCompatibility(subject: string): Promise<CompatibilityLevel | undefined> {
    try {
      const body = await this.request<{
        compatibilityLevel?: CompatibilityLevel;
        compatibility?: CompatibilityLevel;
      }>("GET", `/config/${enc(subject)}`);
      return body.compatibilityLevel ?? body.compatibility;
    } catch (error) {
      if (error instanceof SchemaRegistryError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** Sets a subject's mode (Confluent needs IMPORT for `importVersion`). */
  async setMode(subject: string, mode: RegistryMode): Promise<void> {
    await this.request("PUT", `/mode/${enc(subject)}`, { mode });
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.url}${path}`, {
      method,
      headers: this.headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const e = (json ?? {}) as { error_code?: number; message?: string };
      throw new SchemaRegistryError(
        `${method} ${path}: ${res.status} ${e.message ?? (text.slice(0, 200) || res.statusText)}`,
        res.status,
        e.error_code,
      );
    }
    return json as T;
  }
}

const enc = encodeURIComponent;

function toBody(input: SchemaInput): Record<string, unknown> {
  const body: Record<string, unknown> = { schema: input.schema };
  // The registry treats a missing schemaType as AVRO.
  if (input.schemaType && input.schemaType !== "AVRO") body.schemaType = input.schemaType;
  if (input.references && input.references.length > 0) body.references = input.references;
  return body;
}
