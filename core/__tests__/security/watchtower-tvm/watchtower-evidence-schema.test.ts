import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { safeStringify } from '../../../protocol/serialization';
import {
  assertNativeWatchtowerEvidence,
  assertWatchtowerEvidence,
  buildWatchtowerEvidence,
  NATIVE_WATCHTOWER_FILES,
  NATIVE_WATCHTOWER_SCHEMA,
  type WatchtowerPhase,
} from '../../../scripts/release/native-watchtower-evidence';

const SHA = 'c'.repeat(40);
const ZERO = `0x${'0'.repeat(64)}`;
const receipt = (byte: string, block: number) => ({ txid: `0x${byte.repeat(32).toUpperCase()}`, blockNumber: block, energyUsageTotal: 910_000 });
const finalState = { nonce: 1n << 40n, disputeHash: ZERO, watchedReserve: 1_000n, counterpartyReserve: 0n, collateral: 0n };
const input = (phase: WatchtowerPhase, overrides: Record<string, unknown> = {}) => ({
  phase,
  gitHead: SHA,
  chainId: 2414086651,
  accountKey: `0x${'ab'.repeat(64)}`,
  lookupKey: `0x${'77'.repeat(32)}`,
  receipts: [receipt('aa', 40), receipt('bb', 44)],
  state: finalState,
  ...overrides,
});
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

const writePair = async (restore: Record<string, unknown> = {}, drill: Record<string, unknown> = {}): Promise<string> => {
  const stand = await mkdtemp(join(tmpdir(), 'xln-watchtower-evidence-'));
  roots.push(stand);
  await mkdir(join(stand, 'watchtower'));
  await writeFile(join(stand, NATIVE_WATCHTOWER_FILES.drill), safeStringify(buildWatchtowerEvidence(input('drill', drill))));
  await writeFile(join(stand, NATIVE_WATCHTOWER_FILES.restore), safeStringify(buildWatchtowerEvidence(input('restore', restore))));
  return stand;
};

test('built evidence is whitelisted, canonical and carries the schema and candidate SHA', () => {
  const drill = buildWatchtowerEvidence(input('drill'));
  expect(drill.schema).toBe(NATIVE_WATCHTOWER_SCHEMA);
  expect(drill.gitHead).toBe(SHA);
  expect(drill.submitted.map(entry => entry.txid)).toEqual(['aa'.repeat(32), 'bb'.repeat(32)]);
  expect(drill.finalState).toEqual({ nonce: '1099511627776', disputeHash: ZERO, watchedReserve: '1000', counterpartyReserve: '0', collateral: '0' });
  expect(drill.towerRestartedBetweenSubmissions).toBe(true);
  expect(buildWatchtowerEvidence(input('restore')).towerRestartedBetweenSubmissions).toBe(false);
  expect(assertWatchtowerEvidence(drill, { phase: 'drill', gitHead: SHA })).toEqual(drill);
});

test('the validator refuses extra keys, a wrong schema, phase or SHA, and incomplete or unmade-whole outcomes', () => {
  const good = buildWatchtowerEvidence(input('drill'));
  const expected = { phase: 'drill', gitHead: SHA } as const;
  const bad: Array<[string, Record<string, unknown>, string]> = [
    ['secret field', { ...good, privateKey: `0x${'11'.repeat(32)}` }, 'EVIDENCE_KEYS'],
    ['schema', { ...good, schema: 'xln-native-tvm-watchtower-v0' }, 'EVIDENCE_SCHEMA'],
    ['phase', { ...good, phase: 'restore' }, 'EVIDENCE_PHASE'],
    ['sha', { ...good, gitHead: 'd'.repeat(40) }, 'EVIDENCE_SHA'],
    ['short sha', { ...good, gitHead: 'cccc' }, 'EVIDENCE_SHA'],
    ['one submission', { ...good, submitted: good.submitted.slice(0, 1) }, 'EVIDENCE_SUBMISSIONS'],
    ['duplicate txid', { ...good, submitted: [good.submitted[0], good.submitted[0]] }, 'EVIDENCE_TXID'],
    ['receipt extra field', { ...good, submitted: [{ ...good.submitted[0], raw: 'x' }, good.submitted[1]] }, 'EVIDENCE_KEYS'],
    ['attacker paid', { ...good, finalState: { ...good.finalState, counterpartyReserve: '200' } }, 'NOT_MADE_WHOLE'],
    ['collateral left', { ...good, finalState: { ...good.finalState, collateral: '300' } }, 'NOT_MADE_WHOLE'],
    ['dispute open', { ...good, finalState: { ...good.finalState, disputeHash: `0x${'12'.repeat(32)}` } }, 'DISPUTE_OPEN'],
    ['resubmitted', { ...good, resubmissionsAfterRestore: 1 }, 'RESUBMITTED'],
  ];
  for (const [label, value, reason] of bad) {
    expect(() => assertWatchtowerEvidence(value, expected), label).toThrow(reason);
  }
});

test('the pair of fresh-stand files must describe one defended account, one chain and the same transactions', async () => {
  await expect(assertNativeWatchtowerEvidence(await writePair(), SHA)).toBeUndefined();
  expect(() => assertNativeWatchtowerEvidence(roots[0] as string, 'd'.repeat(40))).toThrow('EVIDENCE_SHA');
  expect(() => assertNativeWatchtowerEvidence('/nonexistent-stand', SHA)).toThrow();
  const otherTx = await writePair({ receipts: [receipt('aa', 40), receipt('cc', 44)] });
  expect(() => assertNativeWatchtowerEvidence(otherTx, SHA)).toThrow('EVIDENCE_PAIR_MISMATCH');
  const otherChain = await writePair({ chainId: 1 });
  expect(() => assertNativeWatchtowerEvidence(otherChain, SHA)).toThrow('EVIDENCE_PAIR_MISMATCH');
  const otherAccount = await writePair({ accountKey: `0x${'cd'.repeat(64)}` });
  expect(() => assertNativeWatchtowerEvidence(otherAccount, SHA)).toThrow('EVIDENCE_PAIR_MISMATCH');
});
