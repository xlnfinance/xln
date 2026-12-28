/**
 * Independent oracle for encodeAccountStateValue: builds the whole typed node
 * tree and lets ethers encode it.
 */
import { ethers } from 'ethers';
import { utf8Bytes } from '../../protocol/crypto/keccak-text';
import { compareStableText } from '../../protocol/serialization';
import { compareBytes } from '../../support/bytes/hex-bytes';

type RlpNode = string | RlpNode[];

const textNode = (value: string): string => ethers.hexlify(utf8Bytes(value));

const scalarNode = (value: null | boolean | number | bigint | string): RlpNode => {
  if (value === null) return [textNode('null')];
  if (typeof value === 'boolean') return [textNode('bool'), value ? '0x01' : '0x00'];
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`ACCOUNT_STATE_RLP_NON_SAFE_INTEGER:${String(value)}`);
    }
    const normalized = value === 0 ? 0 : value;
    return [textNode('number'), textNode(String(normalized))];
  }
  if (typeof value === 'bigint') {
    const magnitude = value < 0n ? -value : value;
    return [textNode('bigint'), value < 0n ? '0x01' : '0x00', ethers.toBeHex(magnitude)];
  }
  return [textNode('string'), textNode(value)];
};

const encodeRlpNode = (node: RlpNode): Uint8Array => ethers.getBytes(ethers.encodeRlp(node));

const MAX_RLP_DEPTH = 128;

const assertNoDuplicateSortKeys = <T>(
  entries: readonly T[],
  getKey: (entry: T) => Uint8Array,
  code: string,
): void => {
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1];
    const current = entries[index];
    if (previous !== undefined && current !== undefined && compareBytes(getKey(previous), getKey(current)) === 0) {
      throw new Error(code);
    }
  }
};

const assertPlainObject = (value: object): void => {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`ACCOUNT_STATE_RLP_UNSUPPORTED_OBJECT:${Object.prototype.toString.call(value)}`);
  }
};

const canonicalRlpNode = (value: unknown, seen: Set<object> = new Set(), depth = 0): RlpNode => {
  if (depth > MAX_RLP_DEPTH) throw new Error(`ACCOUNT_STATE_RLP_DEPTH_EXCEEDED:${depth}`);
  if (value === null || ['boolean', 'number', 'bigint', 'string'].includes(typeof value)) {
    return scalarNode(value as null | boolean | number | bigint | string);
  }
  if (typeof value !== 'object' || value === null) {
    throw new Error(`ACCOUNT_STATE_RLP_UNSUPPORTED:${typeof value}`);
  }
  if (seen.has(value)) throw new Error('ACCOUNT_STATE_RLP_CYCLE');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return [textNode('array'), ...value.map(entry => canonicalRlpNode(entry, seen, depth + 1))];
    }
    if (value instanceof Map) {
      const entries = Array.from(value.entries()).map(([key, entry]) => {
        const keyNode = canonicalRlpNode(key, seen, depth + 1);
        return {
          node: [keyNode, canonicalRlpNode(entry, seen, depth + 1)] satisfies RlpNode[],
          sortKey: encodeRlpNode(keyNode),
        };
      });
      entries.sort((left, right) => compareBytes(left.sortKey, right.sortKey));
      assertNoDuplicateSortKeys(entries, entry => entry.sortKey, 'ACCOUNT_STATE_RLP_DUPLICATE_MAP_KEY');
      return [textNode('map'), ...entries.map(entry => entry.node)];
    }
    if (value instanceof Set) {
      const entries = Array.from(value.values()).map((entry) => {
        const node = canonicalRlpNode(entry, seen, depth + 1);
        return { node, sortKey: encodeRlpNode(node) };
      }).sort((left, right) => compareBytes(left.sortKey, right.sortKey));
      assertNoDuplicateSortKeys(entries, entry => entry.sortKey, 'ACCOUNT_STATE_RLP_DUPLICATE_SET_ENTRY');
      return [textNode('set'), ...entries.map(entry => entry.node)];
    }
    assertPlainObject(value);
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => compareStableText(left, right))
      .map(([key, entry]) => [textNode(key), canonicalRlpNode(entry, seen, depth + 1)] satisfies RlpNode[]);
    return [textNode('object'), ...entries];
  } finally {
    seen.delete(value);
  }
};

export const encodeAccountStateValueOracle = (value: unknown): Uint8Array =>
  encodeRlpNode(canonicalRlpNode(value));
