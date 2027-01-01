/**
 * Copies one schema registry into another with the same global ids, so records
 * produced in one place (and copied elsewhere, e.g. by MirrorMaker 2) carry ids
 * the other registry resolves to the same schema. The source is the one place
 * schemas are registered; copies are kept in step by calling this on a timer.
 * Never overwrites: a target version that differs from the source's is reported
 * as a conflict and left alone, unless `settle` is set (see settle.ts).
 */
import { SchemaRegistryClient, SchemaRegistryError, type SubjectVersion } from "./client.js";
import { isSettlingSubject, settleSubject, type SettledSubject } from "./settle.js";

export interface CopySchemasOptions {
  /** Only these subjects (default: every subject in the source). */
  readonly subjects?: readonly string[];
  /** Put each subject in IMPORT mode while copying (Confluent needs it; Redpanda doesn't). */
  readonly importMode?: boolean;
  /**
   * When a version differs (two registries registered apart), rewrite the
   * target's subject to the merged history instead of reporting a conflict
   * (`settleSubject`). Every registry copying from every other with this set ends
   * with the same history. Redpanda's registry.
   */
  readonly settle?: boolean;
}

export interface SchemaConflict {
  readonly subject: string;
  readonly version: number;
  /** The source's id for this version. */
  readonly id: number;
  readonly reason: string;
}

export interface CopySchemasResult {
  /** Versions written to the target this time. */
  readonly copied: readonly { subject: string; version: number; id: number }[];
  /** Versions the target already held with the same id and schema. */
  readonly unchanged: number;
  /** Subjects whose compatibility level was set on the target. */
  readonly compatibility: readonly string[];
  readonly conflicts: readonly SchemaConflict[];
  /** Subjects rewritten to the merged history (with `settle`). */
  readonly settled?: readonly SettledSubject[];
}

const sameSchema = (a: SubjectVersion, b: SubjectVersion): boolean =>
  a.id === b.id && (a.schemaType ?? "AVRO") === (b.schemaType ?? "AVRO");

export async function copySchemas(
  source: SchemaRegistryClient,
  target: SchemaRegistryClient,
  opts: CopySchemasOptions = {},
): Promise<CopySchemasResult> {
  const copied: { subject: string; version: number; id: number }[] = [];
  const compatibility: string[] = [];
  const conflicts: SchemaConflict[] = [];
  const settled: SettledSubject[] = [];
  let unchanged = 0;
  // A subject held only while another registry settles (settle.ts) isn't copied.
  const subjects = (opts.subjects ?? (await source.listSubjects())).filter(
    (s) => !isSettlingSubject(s),
  );
  for (const subject of subjects) {
    const versions = await source.listVersions(subject);
    if (versions.length === 0) continue;
    const held = new Set(await target.listVersions(subject));
    const level = await source.getSubjectCompatibility(subject);
    if (level !== undefined && (await target.getSubjectCompatibility(subject)) !== level) {
      await target.setCompatibility(subject, level);
      compatibility.push(subject);
    }
    let imported = false;
    try {
      for (const version of versions.sort((a, b) => a - b)) {
        const want = await source.getVersion(subject, version);
        if (held.has(version)) {
          const have = await target.getVersion(subject, version);
          if (sameSchema(want, have)) unchanged += 1;
          else if (opts.settle) {
            const done = await settleSubject(source, target, subject);
            if (done) settled.push(done);
            break;
          } else
            conflicts.push({
              subject,
              version,
              id: want.id,
              reason: `the target holds id ${have.id} as version ${version}`,
            });
          continue;
        }
        if (opts.importMode && !imported) {
          await target.setMode(subject, "IMPORT");
          imported = true;
        }
        try {
          // The target may already hold this schema, with this id, under another
          // subject. Redpanda refuses the id again, even for the same schema ("Overwrite
          // new schema with id 1 is not permitted"), but an import by version alone
          // gives it the id it has. (Confluent's IMPORT mode takes the id as it is.)
          const reuse = !opts.importMode && (await holdsSame(target, want.id, want));
          const id = await target.importVersion(subject, {
            schema: want.schema,
            schemaType: want.schemaType,
            references: want.references,
            ...(reuse ? {} : { id: want.id }),
            version: want.version,
          });
          if (id === want.id) copied.push({ subject, version, id });
          else
            conflicts.push({
              subject,
              version,
              id: want.id,
              reason: `the target kept it as id ${id}`,
            });
        } catch (error) {
          if (!(error instanceof SchemaRegistryError)) throw error;
          conflicts.push({ subject, version, id: want.id, reason: error.message });
        }
      }
    } finally {
      if (imported) await target.setMode(subject, "READWRITE");
    }
  }
  return opts.settle
    ? { copied, unchanged, compatibility, conflicts, settled }
    : { copied, unchanged, compatibility, conflicts };
}

/** Whether the registry already has `id` for this very schema (under any subject). */
async function holdsSame(
  registry: SchemaRegistryClient,
  id: number,
  schema: SubjectVersion,
): Promise<boolean> {
  try {
    return sameSchema(schema, {
      ...(await registry.getSchemaById(id)),
      subject: schema.subject,
      version: schema.version,
      id,
    });
  } catch (error) {
    if (error instanceof SchemaRegistryError && error.status === 404) return false;
    throw error;
  }
}
