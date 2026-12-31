/**
 * Settles a subject whose history two registries wrote apart: two regions cut off
 * from each other each registered new versions, so the same version number holds
 * a different schema in each. Ids are still unique (each region registers from its
 * own id block, `registerInBlock`), so records decode the same everywhere; only the
 * subjects' version lists differ, which would leave "latest" and compatibility
 * checks different per region.
 *
 * Every registry rewrites its own copy to one history that any of them computes
 * the same way (`mergeHistories`): the versions both held in the same order, then
 * every version added apart, ordered by id. Ids grow within a block and blocks
 * follow the regions' order, so that is each region's additions in the order they
 * were made, the first region's first. Each schema keeps its id; versions move.
 */
import { SchemaRegistryClient, SchemaRegistryError, type SubjectVersion } from "./client.js";

/**
 * The settled history of a subject, as ids in version order: the longest prefix
 * both share, then every other id of either, ascending. The same for (a, b) and
 * (b, a), and repeated merges with a third history agree whatever the order.
 */
export function mergeHistories(a: readonly number[], b: readonly number[]): number[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  const shared = a.slice(0, prefix);
  const seen = new Set(shared);
  const rest = [...new Set([...a.slice(prefix), ...b.slice(prefix)])].filter((id) => !seen.has(id));
  return [...shared, ...rest.sort((x, y) => x - y)];
}

/** True when the two histories diverge: neither is the start of the other. */
export function historiesDiverge(a: readonly number[], b: readonly number[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return true;
  return false;
}

export interface SettledSubject {
  readonly subject: string;
  /** The target's ids in version order, before and after. */
  readonly before: readonly number[];
  readonly after: readonly number[];
}

/** The subject that holds moved schemas while their versions are rewritten, so their ids keep resolving. */
export const settlingSubject = (subject: string): string => `${subject}.__settling`;
export const isSettlingSubject = (subject: string): boolean => subject.endsWith(".__settling");

/**
 * Rewrites `subject` on `target` to the merged history of the target's and the
 * source's versions. Moved schemas are first held under `settlingSubject`, so their
 * ids resolve throughout; the subject's compatibility is off while versions move
 * (each half was checked against the shared versions when it was registered, but
 * not against the other half) and restored afterwards. Written for Redpanda's
 * registry. Safe to run again after a failure part way.
 */
export async function settleSubject(
  source: SchemaRegistryClient,
  target: SchemaRegistryClient,
  subject: string,
): Promise<SettledSubject | undefined> {
  const read = async (client: SchemaRegistryClient): Promise<SubjectVersion[]> => {
    const versions = (await client.listVersions(subject)).sort((x, y) => x - y);
    return Promise.all(versions.map((v) => client.getVersion(subject, v)));
  };
  const held = await read(target);
  const theirs = await read(source);
  const before = held.map((v) => v.id);
  const after = mergeHistories(
    before,
    theirs.map((v) => v.id),
  );
  if (after.length === before.length && after.every((id, i) => id === before[i])) return undefined;

  const schemas = new Map<number, SubjectVersion>();
  for (const v of [...theirs, ...held]) schemas.set(v.id, v);
  let from = 0;
  while (from < before.length && before[from] === after[from]) from += 1;

  const parking = settlingSubject(subject);
  const level = await target.getSubjectCompatibility(subject);
  await target.setCompatibility(parking, "NONE");
  await target.setCompatibility(subject, "NONE");
  try {
    // Hold every schema about to move, so its id resolves while it has no version.
    for (const v of held.slice(from)) {
      const id = await target.register(parking, {
        schema: v.schema,
        schemaType: v.schemaType,
        references: v.references,
      });
      if (id !== v.id)
        throw new SchemaRegistryError(`holding ${subject} id ${v.id} gave id ${id}`, 409);
    }
    for (const v of held.slice(from).reverse()) await target.deleteVersion(subject, v.version);
    for (let i = from; i < after.length; i++) {
      const id = after[i]!;
      const v = schemas.get(id)!;
      const input = {
        schema: v.schema,
        schemaType: v.schemaType,
        references: v.references,
        version: i + 1,
      };
      // A schema the target already holds (under the parking subject) goes back
      // by its text, keeping its id; a new one is imported with its id.
      const known = await target.getSchemaById(id).then(
        () => true,
        (error: unknown) => {
          if (error instanceof SchemaRegistryError && error.status === 404) return false;
          throw error;
        },
      );
      const kept = await target.importVersion(subject, known ? input : { ...input, id });
      if (kept !== id)
        throw new SchemaRegistryError(
          `${subject} version ${i + 1} kept id ${kept}, not ${id}`,
          409,
        );
    }
  } finally {
    if (level === undefined) await target.clearSubjectCompatibility(subject);
    else await target.setCompatibility(subject, level);
  }
  await target.deleteSubject(parking);
  await target.clearSubjectCompatibility(parking);
  return { subject, before, after };
}
