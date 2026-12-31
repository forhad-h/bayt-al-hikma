/**
 * Schema ids that never collide across regions, so any region can take over
 * registering schemas when the preferred one is gone (Ibn Majid ADR 0016, update
 * of 2026-12-31). Each region registers only with ids from its own block
 * (`index * size + 1` to `(index + 1) * size`), never with the registry's own next
 * id, which would follow ids copied in from other blocks. Copies keep their ids,
 * so a record's id means the same schema in every region, whichever registered it.
 */
import { SchemaRegistryClient, SchemaRegistryError, type SchemaInput } from "./client.js";

export interface IdBlock {
  /** First id of the block, inclusive. */
  readonly first: number;
  /** Last id of the block, inclusive. */
  readonly last: number;
}

export const DEFAULT_BLOCK_SIZE = 1_000_000;

/** The block of the region at `index` in the agreed order (0 holds ids 1..size). */
export function idBlock(index: number, size = DEFAULT_BLOCK_SIZE): IdBlock {
  if (!Number.isInteger(index) || index < 0) throw new Error(`not a region index: ${index}`);
  return { first: index * size + 1, last: (index + 1) * size };
}

/** The highest id the registry holds inside the block (0 when none). */
export async function highestIdIn(registry: SchemaRegistryClient, block: IdBlock): Promise<number> {
  let highest = 0;
  for (const subject of await registry.listSubjects()) {
    for (const version of await registry.listVersions(subject)) {
      const { id } = await registry.getVersion(subject, version);
      if (id >= block.first && id <= block.last && id > highest) highest = id;
    }
  }
  return highest;
}

/**
 * Registers a schema with an id from `block`: the id the subject already has for
 * it, or the next free one in the block as the subject's next version. The schema
 * must be compatible with the subject's latest version under the subject's level,
 * as a plain register would require. Retries when another writer took the id first.
 */
export async function registerInBlock(
  registry: SchemaRegistryClient,
  subject: string,
  input: SchemaInput,
  block: IdBlock,
  attempts = 3,
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const held = await registry.lookup(subject, input);
    if (held) return held.id;
    const compat = await registry.checkCompatibility(subject, input);
    if (!compat.compatible)
      throw new SchemaRegistryError(
        `${subject}: not compatible with the latest version (${compat.messages.join("; ") || "no reason given"})`,
        409,
        409,
      );
    const versions = await registry.listVersions(subject);
    const version = versions.length === 0 ? 1 : Math.max(...versions) + 1;
    const next = Math.max(await highestIdIn(registry, block), block.first - 1) + 1;
    if (next > block.last) throw new Error(`id block ${block.first}..${block.last} is full`);
    try {
      return await registry.importVersion(subject, { ...input, id: next, version });
    } catch (error) {
      if (attempt >= attempts || !(error instanceof SchemaRegistryError)) throw error;
    }
  }
}
