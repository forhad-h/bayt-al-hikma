/**
 * Copies one schema registry into another with the same global ids, so records
 * produced in one place (and copied elsewhere, e.g. by MirrorMaker 2) carry ids
 * the other registry resolves to the same schema. The source is the one place
 * schemas are registered; copies are kept in step by calling this on a timer.
 * Never overwrites: a target version that differs from the source's is reported
 * as a conflict and left alone.
 */
import { SchemaRegistryClient, SchemaRegistryError, type SubjectVersion } from "./client.js";

export interface CopySchemasOptions {
  /** Only these subjects (default: every subject in the source). */
  readonly subjects?: readonly string[];
  /** Put each subject in IMPORT mode while copying (Confluent needs it; Redpanda doesn't). */
  readonly importMode?: boolean;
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
  let unchanged = 0;
  const subjects = opts.subjects ?? (await source.listSubjects());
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
          else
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
          const id = await target.importVersion(subject, {
            schema: want.schema,
            schemaType: want.schemaType,
            references: want.references,
            id: want.id,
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
  return { copied, unchanged, compatibility, conflicts };
}
