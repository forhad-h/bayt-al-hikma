/**
 * Confluent wire format, which Kafka clients, Redpanda and Confluent tooling
 * expect for registry-managed messages:
 *
 *   byte 0      magic byte 0
 *   bytes 1-4   schema id, big-endian
 *   Protobuf only: the message indexes (which message in the .proto), as a
 *               zigzag-varint count followed by zigzag-varint indexes; the
 *               common case, the first message, is the single byte 0
 *   rest        the encoded payload
 */
export const MAGIC_BYTE = 0;

export interface FramedMessage {
  readonly schemaId: number;
  /** Message indexes (Protobuf only); `[0]` is the first message in the file. */
  readonly messageIndexes: readonly number[];
  readonly payload: Uint8Array;
}

const zigzag = (n: number): number => (n << 1) ^ (n >> 31);
const unzigzag = (n: number): number => (n >>> 1) ^ -(n & 1);

function writeVarint(out: number[], value: number): void {
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function readVarint(bytes: Uint8Array, offset: number): [value: number, next: number] {
  let result = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    if (i >= bytes.length) throw new Error("truncated message indexes");
    const b = bytes[i++]!;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 28) throw new Error("message index varint too long");
  }
  return [result >>> 0, i];
}

function header(schemaId: number): number[] {
  if (!Number.isInteger(schemaId) || schemaId < 0 || schemaId > 0x7fffffff) {
    throw new RangeError(`schema id must be a non-negative 32-bit integer, got ${schemaId}`);
  }
  return [
    MAGIC_BYTE,
    (schemaId >>> 24) & 0xff,
    (schemaId >>> 16) & 0xff,
    (schemaId >>> 8) & 0xff,
    schemaId & 0xff,
  ];
}

function concat(prefix: number[], payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.length + payload.length);
  out.set(prefix, 0);
  out.set(payload, prefix.length);
  return out;
}

/** Frames a Protobuf payload: magic byte, schema id, message indexes. */
export function frameProtobuf(
  schemaId: number,
  payload: Uint8Array,
  messageIndexes: readonly number[] = [0],
): Uint8Array {
  const prefix = header(schemaId);
  if (messageIndexes.length === 1 && messageIndexes[0] === 0) prefix.push(0);
  else {
    writeVarint(prefix, zigzag(messageIndexes.length));
    for (const i of messageIndexes) writeVarint(prefix, zigzag(i));
  }
  return concat(prefix, payload);
}

/** Frames an Avro or JSON Schema payload: magic byte and schema id only. */
export function frameSchemaless(schemaId: number, payload: Uint8Array): Uint8Array {
  return concat(header(schemaId), payload);
}

/** True when the bytes start like a registry-framed message (magic byte 0 and a full header). */
export function isFramed(bytes: Uint8Array | null | undefined): bytes is Uint8Array {
  return !!bytes && bytes.length >= 5 && bytes[0] === MAGIC_BYTE;
}

/** Reads the frame of a Protobuf message. Throws when the bytes are not framed. */
export function unframeProtobuf(bytes: Uint8Array): FramedMessage {
  if (!isFramed(bytes)) throw new Error("not a registry-framed message (no magic byte 0)");
  const schemaId = ((bytes[1]! << 24) | (bytes[2]! << 16) | (bytes[3]! << 8) | bytes[4]!) >>> 0;
  let [count, offset] = readVarint(bytes, 5);
  count = unzigzag(count);
  if (count < 0 || count > 64) throw new Error(`bad message index count ${count}`);
  const messageIndexes: number[] = [];
  if (count === 0) messageIndexes.push(0);
  for (let k = 0; k < count; k++) {
    const [raw, next] = readVarint(bytes, offset);
    messageIndexes.push(unzigzag(raw));
    offset = next;
  }
  return { schemaId, messageIndexes, payload: bytes.subarray(offset) };
}
