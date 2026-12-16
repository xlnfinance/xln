import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  assertExternalSnapshotCount,
  decodeExternalWalletSnapshotResponse,
  normalizeOptionalTokenId,
  readExternalWalletSnapshotSource,
  requireExternalSnapshotBigInt,
  resolveExternalWalletSnapshotIngress,
  resolveExternalWalletFinalityDepth,
} from '../../../frontend/src/lib/components/Entity/assets/external-wallet-snapshot';
import { readExternalWalletState, requestExternalWalletSnapshot } from '../../../frontend/src/lib/components/Entity/external-wallet-reader';

const adapterFixture = (input: { head?: unknown; finalityDepth?: unknown; blockHash?: string | null }) => ({
  getCurrentBlockNumber: input.head === undefined ? undefined : async () => input.head,
  getFinalityDepth: input.finalityDepth === undefined ? undefined : () => input.finalityDepth,
  provider: {
    getBlockNumber: async () => input.head ?? 10,
    getBlock: async (height: number) =>
      input.blockHash === null ? null : { number: height, hash: input.blockHash ?? `0xblock${height}` },
  },
});

describe('external wallet snapshot helpers', () => {
  test('source advancement is a rejected read, never a successful balance response', () => {
    const sourceAdvance = { code: 'TRON_SNAPSHOT_SOURCE_ADVANCED', previousHeight: 53, currentHeight: 54 };
    const rejected = { error: 'TRON_SNAPSHOT_SOURCE_CHANGED:previous=53:current=54', sourceAdvance };
    expect(decodeExternalWalletSnapshotResponse(rejected)).toEqual(rejected);
    for (const value of [
      { ...rejected, success: true, nativeBalance: '1' },
      { ...rejected, sourceAdvance: { ...sourceAdvance, currentHeight: 53 } },
      { ...rejected, sourceAdvance: { ...sourceAdvance, currentHeight: '54' } },
      { ...rejected, sourceAdvance: { ...sourceAdvance, balance: '1' } },
    ])
      expect(() => decodeExternalWalletSnapshotResponse(value)).toThrow('EXTERNAL_WALLET_SNAPSHOT_RESPONSE_INVALID');
  });

  test('requires bigint snapshot fields and exact array counts', () => {
    expect(requireExternalSnapshotBigInt(7n, 'nativeBalance')).toBe(7n);
    expect(() => requireExternalSnapshotBigInt(null, 'nativeBalance')).toThrow(
      'EXTERNAL_WALLET_SNAPSHOT_FIELD_MISSING:nativeBalance',
    );
    expect(() => assertExternalSnapshotCount([1, 2], 3, 'allowances')).toThrow(
      'EXTERNAL_WALLET_SNAPSHOT_FIELD_COUNT_MISMATCH:allowances:expected=3:actual=2',
    );
  });

  test('normalizes optional token ids conservatively', () => {
    expect(normalizeOptionalTokenId(2)).toBe(2);
    expect(normalizeOptionalTokenId(3n)).toBe(3);
    expect(normalizeOptionalTokenId('4')).toBe(4);
    expect(normalizeOptionalTokenId(-1)).toBeUndefined();
    expect(normalizeOptionalTokenId('not-number')).toBeUndefined();
    expect(normalizeOptionalTokenId(2.5)).toBe(2.5);
  });

  test('resolves finality depth and snapshot source from adapter state', async () => {
    const adapter = adapterFixture({ head: 12, finalityDepth: 2, blockHash: '0xsource' }) as any;

    expect(resolveExternalWalletFinalityDepth(adapter)).toBe(2);
    await expect(readExternalWalletSnapshotSource(adapter)).resolves.toEqual({
      headBlockNumber: 12,
      sourceHeight: 10,
      sourceHash: '0xsource',
      finalityDepth: 2,
    });
  });

  test('fails loud on invalid finality, head, unavailable source, or missing block hash', async () => {
    expect(() => resolveExternalWalletFinalityDepth(adapterFixture({ finalityDepth: -1 }) as any)).toThrow(
      'EXTERNAL_WALLET_SNAPSHOT_FINALITY_INVALID:-1',
    );
    await expect(readExternalWalletSnapshotSource(adapterFixture({ head: -1 }) as any)).rejects.toThrow(
      'EXTERNAL_WALLET_SNAPSHOT_HEAD_INVALID:-1',
    );
    await expect(
      readExternalWalletSnapshotSource(adapterFixture({ head: 1, finalityDepth: 2 }) as any),
    ).rejects.toThrow('EXTERNAL_WALLET_SNAPSHOT_FINALITY_UNAVAILABLE:head=1:depth=2');
    await expect(
      readExternalWalletSnapshotSource(adapterFixture({ head: 3, finalityDepth: 1, blockHash: null }) as any),
    ).rejects.toThrow('EXTERNAL_WALLET_SNAPSHOT_BLOCK_HASH_MISSING:2');
  });

  test('a listed company share is never read as an ERC-20 coin', async () => {
    const coin = { symbol: 'USDC', address: `0x${'11'.repeat(20)}`, balance: 0n, decimals: 6, tokenId: 1, tokenType: 0 as const };
    const share = { symbol: 'CONTROL-7', address: `0x${'33'.repeat(20)}`, balance: 0n, decimals: 0, tokenId: 4, tokenType: 2 as const };
    const asked: string[][] = [];
    const adapter = {
      ...adapterFixture({ head: 12, finalityDepth: 2 }),
      readWalletSnapshot: async (request: { tokenAddresses: string[] }) => {
        asked.push(request.tokenAddresses);
        return { nativeBalance: 9n, tokenBalances: request.tokenAddresses.map(() => 5n), allowances: [] };
      },
    } as any;
    const owner = `0x${'22'.repeat(20)}`;
    const read = await requestExternalWalletSnapshot('', 'entity', owner, [coin, share], [], adapter);
    expect(asked).toEqual([[coin.address]]);
    expect(read).toMatchObject({ nativeBalance: 9n, balances: [5n, 0n] });
    expect(read?.tokenErrors).toBeUndefined();

    const stored = new Map([[owner, new Map([[`0x${'0'.repeat(40)}`, { balance: 9n }], [coin.address, { balance: 5n }]])]]);
    expect(readExternalWalletState({ balances: stored } as any, [coin, share], owner, [])?.balances).toEqual([5n, 0n]);
  });

  test('cancels an in-flight local observation after runtime switch or quiesce', () => {
    const running = {
      runtimeId: '0xAbC',
      infrastructure: { lifecyclePhase: 'running', persistenceQuiescing: false },
    } as any;
    const quiescing = {
      runtimeId: '0xabc',
      infrastructure: { lifecyclePhase: 'quiescing', persistenceQuiescing: true },
    } as any;

    expect(resolveExternalWalletSnapshotIngress('0xabc', running)).toBe('apply');
    expect(resolveExternalWalletSnapshotIngress('0xabc', quiescing)).toBe('cancel-runtime-quiescing');
    expect(resolveExternalWalletSnapshotIngress('0xabc', { ...running, runtimeId: '0xdef' })).toBe(
      'cancel-runtime-changed',
    );
    expect(resolveExternalWalletSnapshotIngress('0xabc', null)).toBe('cancel-runtime-changed');
    expect(() => resolveExternalWalletSnapshotIngress('', running)).toThrow(
      'EXTERNAL_WALLET_SNAPSHOT_RUNTIME_ID_MISSING',
    );
  });

  test('remote projection sessions read external wallet snapshots through API without live RuntimeReplica', () => {
    const source = readFileSync('frontend/src/lib/components/Entity/workspace/shell/EntityPanelTabs.svelte', 'utf8');
    const fetchStart = source.indexOf('async function fetchExternalTokens');
    const fetchEnd = source.indexOf('const allowanceReads = moveAllowanceRouteEnabled', fetchStart);
    expect(fetchStart).toBeGreaterThan(0);
    expect(fetchEnd).toBeGreaterThan(fetchStart);
    const fetchSource = source.slice(fetchStart, fetchEnd);
    expect(fetchSource).not.toContain("$runtimeControllerHandle.mode === 'remote' && !envAtStart");
    expect(fetchSource).not.toContain('!envAtStart) {');
    expect(fetchSource).toContain('const xln = envAtStart ? await getXLN() : null;');
    expect(fetchSource).toContain('getCurrentEntityJAdapter(xln, envAtStart, "fetch-external-tokens")');
    expect(fetchSource).toContain('await getTokenList(runtimeId, jurisdiction, () => readExternalTokenCatalog(jadapter, resolveApiBase(), entityId))');
    expect(fetchSource).toContain(
      'resolveExternalWalletSpender(jadapter, jurisdiction, panelView.jurisdictions ?? [])',
    );
    expect(source).toContain('const snapshot = await requestExternalWalletSnapshot(');
    expect(source).toContain('if (!snapshot) {');
  });

  test('local wallet reads never certify an incomplete jurisdiction block', () => {
    const source = readFileSync('frontend/src/lib/components/Entity/external-wallet-reader.ts', 'utf8');
    const start = source.indexOf('export async function requestExternalWalletSnapshot');
    const end = source.indexOf('function buildExternalWalletStateSyncSignature', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const requestSource = source.slice(start, end);
    expect(requestSource).not.toContain("'ExternalWalletSnapshot'");
    expect(requestSource).not.toContain("'external-wallet-snapshot-ui-local'");
  });

  test('live wallet balances refresh through read-only snapshots without producing consensus input', () => {
    const source = readFileSync('frontend/src/lib/components/Entity/workspace/shell/EntityPanelTabs.svelte', 'utf8');
    const reader = readFileSync('frontend/src/lib/components/Entity/external-wallet-reader.ts', 'utf8');
    expect(reader).toContain('signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)');
    expect(source).toContain('const externalWalletRefresh = window.setInterval(() => {');
    expect(source).toMatch(/document\.visibilityState !== ["']visible["'] \|\| !activeIsLive/);
    expect(source).toContain('void fetchExternalTokens(true);');
    expect(source).toContain('window.clearInterval(externalWalletRefresh);');
    expect(source).not.toContain("'external-wallet-snapshot-ui-local'");
  });

  test('external wallet snapshot transport failures are non-fatal persistent diagnostics', () => {
    const source = readFileSync('frontend/src/lib/components/Entity/workspace/shell/EntityPanelTabs.svelte', 'utf8');
    const reader = readFileSync('frontend/src/lib/components/Entity/external-wallet-reader.ts', 'utf8');
    expect(reader).toContain('function isExternalWalletSnapshotTransportFailure(message: string): boolean');
    expect(source).toMatch(
      /logEntityPanelDiagnostic\(["']External token snapshot unavailable["'], \{ error: message \}\)/,
    );
    expect(source).toMatch(/logEntityPanelDiagnostic\(["']Failed to fetch external tokens["'], \{ error: message \}\)/);
    expect(source).not.toContain('console.warn');
    expect(source).not.toContain('console.error');
    expect(source).not.toContain('console.info');
  });
});