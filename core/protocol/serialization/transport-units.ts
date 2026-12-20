/**
 * A peer message decodes to at most `MAX_TRANSPORT_DECODED_UNITS` units, counted on its
 * bytes before msgpackr builds anything. The Rust decoder pays the same units before it
 * allocates (`rscore/crates/runtime/src/codec/storage_msgpack.rs`), so both engines refuse
 * the same messages and neither holds more than about 1 GiB of tree for one of them.
 *
 * Every encoded value is one unit, record definitions and a Set's array included. A Map,
 * Set, record instance, bigint or byte array costs `OBJECT_UNITS` more. Every Map entry
 * costs `ENTRY_UNITS` more, and every record entry `ENTRY_UNITS` plus one per `UNIT_BYTES`
 * of its key, which each instance copies. msgpackr compiles a reader for a record it reads
 * often, from source that escapes the keys, so a definition pays `DEFINITION_UNITS` and
 * `ESCAPED_KEY_UNITS` per unit of its copied keys. A timestamp is a Date object.
 *
 * Both engines count the same units on the bytes they both accept. The scanner refuses an
 * extension it cannot count, a Set over anything but an array, and trailing bytes.
 */
export const MAX_TRANSPORT_DECODED_UNITS = 32 * 1024 * 1024;
const OBJECT_UNITS = 20;
const ENTRY_UNITS = 2;
const UNIT_BYTES = 32;
const DEFINITION_UNITS = 1024;
const ESCAPED_KEY_UNITS = 8;
const RECORD_DEFINITION = 0x72;
const SET_EXTENSION = 0x73;
const BIGINT_EXTENSION = 0x42;
const TYPED_ARRAY_EXTENSION = 0x74;
const HEX_BYTES_EXTENSION = 0x48;
const TIMESTAMP_EXTENSION = 0xff;
const UNDEFINED_EXTENSION = 0x00;

type RecordShape = Readonly<{ keys: number; copiedKeyUnits: number }>;

const isArrayMarker = (marker: number): boolean => (marker >= 0x90 && marker <= 0x9f) || marker === 0xdc || marker === 0xdd;

class TransportUnitScanner {
  units = 0;
  #offset = 0;
  readonly #records = new Map<number, RecordShape>();

  constructor(
    private readonly bytes: Uint8Array,
    private readonly limit: number,
  ) {}

  charge(units: number): void {
    this.units += units;
    if (this.units > this.limit) throw new Error(`TRANSPORT_DECODED_UNITS_EXCEEDED:${this.units}`);
  }

  /** Every entry costs at least one unit later; a claim that cannot fit stops here. */
  requireRoom(entries: number): void {
    if (this.units + entries > this.limit) throw new Error(`TRANSPORT_DECODED_UNITS_EXCEEDED:${this.units + entries}`);
  }

  byte(): number {
    const value = this.bytes[this.#offset];
    if (value === undefined) throw new Error(`TRANSPORT_UNITS_TRUNCATED:${this.#offset}`);
    this.#offset += 1;
    return value;
  }

  get finished(): boolean {
    return this.#offset === this.bytes.length;
  }

  peek(): number {
    const value = this.bytes[this.#offset];
    if (value === undefined) throw new Error(`TRANSPORT_UNITS_TRUNCATED:${this.#offset}`);
    return value;
  }

  skip(length: number): void {
    if (length > this.bytes.length - this.#offset) throw new Error(`TRANSPORT_UNITS_TRUNCATED:${this.#offset}`);
    this.#offset += length;
  }

  length(width: 1 | 2 | 4): number {
    let value = 0;
    for (let index = 0; index < width; index += 1) value = value * 0x100 + this.byte();
    return value;
  }

  value(): void {
    this.charge(1);
    const marker = this.byte();
    if (marker <= 0x3f || marker >= 0xe0) return;
    if (marker <= 0x7f) {
      const shape = this.#records.get(marker);
      if (shape !== undefined) this.instance(shape);
      return;
    }
    if (marker <= 0x8f) return this.map(marker & 0x0f);
    if (marker <= 0x9f) return this.array(marker & 0x0f);
    if (marker <= 0xbf) return this.skip(marker & 0x1f);
    switch (marker) {
      case 0xc0:
      case 0xc2:
      case 0xc3:
        return;
      case 0xc4:
        return this.binary(this.length(1));
      case 0xc5:
        return this.binary(this.length(2));
      case 0xc6:
        return this.binary(this.length(4));
      case 0xc7:
        return this.extension(this.length(1), false);
      case 0xc8:
        return this.extension(this.length(2), false);
      case 0xc9:
        return this.extension(this.length(4), false);
      case 0xcc:
      case 0xd0:
        return this.skip(1);
      case 0xcd:
      case 0xd1:
        return this.skip(2);
      case 0xca:
      case 0xce:
      case 0xd2:
        return this.skip(4);
      case 0xcb:
        return this.skip(8);
      case 0xcf:
      case 0xd3:
        this.skip(8);
        return this.charge(OBJECT_UNITS);
      case 0xd4:
        return this.extension(1, true);
      case 0xd5:
        return this.extension(2, true);
      case 0xd6:
        return this.extension(4, true);
      case 0xd7:
        return this.extension(8, true);
      case 0xd8:
        return this.extension(16, true);
      case 0xd9:
        return this.skip(this.length(1));
      case 0xda:
        return this.skip(this.length(2));
      case 0xdb:
        return this.skip(this.length(4));
      case 0xdc:
        return this.array(this.length(2));
      case 0xdd:
        return this.array(this.length(4));
      case 0xde:
        return this.map(this.length(2));
      case 0xdf:
        return this.map(this.length(4));
      default:
        throw new Error(`TRANSPORT_UNITS_MARKER:${marker}`);
    }
  }

  array(length: number): void {
    this.requireRoom(length);
    for (let index = 0; index < length; index += 1) this.value();
  }

  map(length: number): void {
    this.requireRoom(length * 2);
    this.charge(OBJECT_UNITS + ENTRY_UNITS * length);
    for (let index = 0; index < length * 2; index += 1) this.value();
  }

  binary(length: number): void {
    this.skip(length);
    this.charge(OBJECT_UNITS);
  }

  instance(shape: RecordShape): void {
    this.charge(OBJECT_UNITS + ENTRY_UNITS * shape.keys + shape.copiedKeyUnits);
    for (let index = 0; index < shape.keys; index += 1) this.value();
  }

  /** msgpackr reads a record definition only in the one-byte fixext form. */
  extension(length: number, fixed: boolean): void {
    const type = this.byte();
    if (type === RECORD_DEFINITION && fixed && length === 1) return this.definition(this.byte());
    if (type === SET_EXTENSION && length === 1) {
      const filler = this.byte();
      const inner = this.peek();
      if (filler !== 0 || !isArrayMarker(inner)) throw new Error(`TRANSPORT_UNITS_SET:${filler}:${inner}`);
      this.charge(OBJECT_UNITS);
      return this.value();
    }
    if (type === BIGINT_EXTENSION || type === TYPED_ARRAY_EXTENSION || type === TIMESTAMP_EXTENSION) {
      this.skip(length);
      return this.charge(OBJECT_UNITS);
    }
    if (type === HEX_BYTES_EXTENSION || type === UNDEFINED_EXTENSION) return this.skip(length);
    throw new Error(`TRANSPORT_UNITS_EXTENSION:${type}:${length}`);
  }

  /** A definition key is a string, or canonical hex bytes that decode to `0x` text. */
  keyLength(marker: number): number {
    if (marker >= 0xa0 && marker <= 0xbf) return this.skipKey(marker & 0x1f);
    if (marker === 0xd9) return this.skipKey(this.length(1));
    if (marker === 0xda) return this.skipKey(this.length(2));
    if (marker === 0xdb) return this.skipKey(this.length(4));
    const payload = marker === 0xd8 ? 16
      : marker === 0xc7 ? this.length(1)
        : marker === 0xc8 ? this.length(2)
          : marker === 0xc9 ? this.length(4)
            : -1;
    if (payload < 0 || this.byte() !== HEX_BYTES_EXTENSION) throw new Error(`TRANSPORT_UNITS_RECORD_KEYS:${marker}`);
    this.skip(payload);
    return 2 + payload * 2;
  }

  skipKey(length: number): number {
    this.skip(length);
    return length;
  }

  /** The keys of a definition are an array of strings; each instance copies them. */
  definition(id: number): void {
    if (id < 0x40 || id > 0x7f) throw new Error(`TRANSPORT_UNITS_RECORD_ID:${id}`);
    this.charge(1);
    const marker = this.byte();
    const keys = marker >= 0x90 && marker <= 0x9f ? marker & 0x0f
      : marker === 0xdc ? this.length(2)
        : marker === 0xdd ? this.length(4)
          : -1;
    if (keys < 0) throw new Error(`TRANSPORT_UNITS_RECORD_KEYS:${marker}`);
    this.requireRoom(keys);
    let copiedKeyUnits = 0;
    for (let index = 0; index < keys; index += 1) {
      this.charge(1);
      copiedKeyUnits += Math.floor(this.keyLength(this.byte()) / UNIT_BYTES);
    }
    this.charge(DEFINITION_UNITS + ESCAPED_KEY_UNITS * copiedKeyUnits);
    const shape = { keys, copiedKeyUnits };
    this.#records.set(id, shape);
    this.instance(shape);
  }
}

/** Units of one encoded transport value; throws once they pass `limit`. */
export const transportEncodedUnits = (bytes: Uint8Array, limit = MAX_TRANSPORT_DECODED_UNITS): number => {
  const scanner = new TransportUnitScanner(bytes, limit);
  scanner.value();
  if (!scanner.finished) throw new Error('TRANSPORT_UNITS_TRAILING');
  return scanner.units;
};
