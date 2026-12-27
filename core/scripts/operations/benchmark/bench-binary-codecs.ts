/**
 * Benchmark: JSON+hex vs msgpack vs msgpack-positional vs RLP (+ gzip/snappy)
 * on representative XLN Account/Entity/Frame payloads.
 * Run: bun run core/scripts/operations/benchmark/bench-binary-codecs.ts
 */
import { gzipSync, gunzipSync } from 'node:zlib';
import { encodeRlp, decodeRlp } from 'ethers';
import {
  encodeBinaryPayload,
  decodeBinaryPayload,
} from '../../../protocol/serialization/binary-codec';
import { serializeTaggedJson, deserializeTaggedJson } from '../../../protocol/serialization';

const makePayload = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    counterpartyId: `0x${i.toString(16).padStart(64, '0')}`,
    tokenId: (i % 4) + 1,
    offdelta: BigInt(i * 123_456_789) - 500_000n,
    ondelta: BigInt(i * 10_000),
    leftCreditLimit: 1_000_000_000n,
    rightCreditLimit: 500_000_000n,
    leftHold: 25_000n,
    rightHold: 0n,
    height: i + 1,
    frameHash: `0x${((i * 2654435761) >>> 0).toString(16).padStart(64, 'a')}`,
  }));

const makePositional = (rows: ReturnType<typeof makePayload>) =>
  rows.map(r => [
    Buffer.from(r.counterpartyId.slice(2), 'hex'),
    r.tokenId,
    r.offdelta,
    r.ondelta,
    r.leftCreditLimit,
    r.rightCreditLimit,
    r.leftHold,
    r.rightHold,
    r.height,
    Buffer.from(r.frameHash.slice(2), 'hex'),
  ]);

const makeRlpRows = (rows: ReturnType<typeof makePayload>) =>
  rows.map(r => [
    r.counterpartyId,
    `0x${r.tokenId.toString(16)}`,
    r.offdelta >= 0n ? `0x${r.offdelta.toString(16)}` : `0x01${(-r.offdelta).toString(16).padStart(16, '0')}`,
    `0x${r.ondelta.toString(16)}`,
    `0x${r.leftCreditLimit.toString(16)}`,
    `0x${r.rightCreditLimit.toString(16)}`,
    `0x${r.leftHold.toString(16)}`,
    `0x${r.rightHold.toString(16)}`,
    `0x${r.height.toString(16)}`,
    r.frameHash,
  ]);

const bench = (
  name: string,
  encode: () => Uint8Array,
  decode: (bytes: Uint8Array) => unknown,
  iterations = 100,
) => {
  const sample = encode();
  decode(sample);
  const t0 = performance.now();
  for (let i = 0; i < iterations; i += 1) encode();
  const encMs = (performance.now() - t0) / iterations;
  const t1 = performance.now();
  for (let i = 0; i < iterations; i += 1) decode(sample);
  const decMs = (performance.now() - t1) / iterations;
  const gz = gzipSync(sample);
  const t2 = performance.now();
  gunzipSync(gz);
  const gunzMs = performance.now() - t2;
  return {
    codec: name,
    rawBytes: sample.byteLength,
    gzipBytes: gz.byteLength,
    encMs: Number(encMs.toFixed(3)),
    decMs: Number(decMs.toFixed(3)),
    gunzMs: Number(gunzMs.toFixed(3)),
  };
};

const rows = makePayload(200);
const posRows = makePositional(rows);
const rlpRows = makeRlpRows(rows);
const enc = new TextEncoder();
const dec = new TextDecoder();

const results = [
  bench(
    'tagged-json+hex',
    () => enc.encode(serializeTaggedJson(rows)),
    b => deserializeTaggedJson(dec.decode(b)),
  ),
  bench(
    'msgpack-map',
    () => encodeBinaryPayload(rows),
    b => decodeBinaryPayload(b),
  ),
  bench(
    'msgpack-positional',
    () => encodeBinaryPayload(posRows),
    b => decodeBinaryPayload(b),
  ),
  bench(
    'rlp-positional',
    () => {
      const hex = encodeRlp(rlpRows);
      return Buffer.from(hex.slice(2), 'hex');
    },
    b => decodeRlp(`0x${Buffer.from(b).toString('hex')}`),
  ),
];

console.table(results);
