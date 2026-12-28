import { expect, test } from 'bun:test';

import { applyWatcherJurisdictionCursor, buildRegisteredTokenCursorTx } from '../../../jurisdiction/adapter/watcher/observe/watcher-cursor';
import { validateRuntimeTx } from '../../../runtime/decode/runtime-tx';
import type { RuntimeReplica } from '../../../runtime/types';
import { validateJReplicas } from '../../../runtime/decode/j-schema';
import { buildCanonicalJReplicaSnapshot } from '../../../node/storage/wal/snapshot';
import { createTestJReplica } from '../../helpers/j-replica';

// Same-J matching reads token dimensions from the J replica inside the Entity transition and
// halts without them. A checkpoint that dropped the registry stopped every restarted hub on
// its first swap offer.
test('a checkpointed J replica keeps the token registry that same-J matching reads', () => {
  const tokenRegistry = [{
    symbol: 'USDC', name: 'USD Coin', address: `0x${'aa'.repeat(20)}`,
    decimals: 6, tokenId: 1, tokenType: 0 as const, externalTokenId: 0n,
  }];
  const snapshot = buildCanonicalJReplicaSnapshot(createTestJReplica({ name: 'Testnet', chainId: 31337, tokenRegistry }));
  expect(snapshot.tokenRegistry).toEqual(tokenRegistry);
  expect(snapshot.tokenRegistry).not.toBe(tokenRegistry);
  const [[, decoded]] = validateJReplicas([['Testnet', snapshot]], 'J_REPLICAS');
  expect(decoded.tokenRegistry).toEqual(tokenRegistry);
  expect(() => validateJReplicas(
    [['Testnet', { ...snapshot, tokenRegistry: [{ ...tokenRegistry[0], decimals: '6' }] }]],
    'J_REPLICAS',
  )).toThrow();
});

// Post-import TokenRegistered events (such as company IPO CONTROL/DIVIDEND shares) must update
// jReplica.tokenRegistry deterministically through a WAL cursor tx without advancing blockNumber
// ahead of Entity finality, and reject mismatched or conflicting token metadata fail-closed.
test('TokenRegistered cursor tx deterministically merges tokenRegistry without advancing blockNumber', () => {
  const depository = `0x${'11'.repeat(20)}`;
  const usdc = {
    symbol: 'USDC', name: 'USD Coin', address: `0x${'aa'.repeat(20)}`,
    decimals: 6, tokenId: 1, tokenType: 1 as const, externalTokenId: 0n,
  };
  const shares = {
    symbol: 'ACME-DIV', name: 'ACME Dividend Share', address: `0x${'bb'.repeat(20)}`,
    decimals: 18, tokenId: 10, tokenType: 1 as const, externalTokenId: 0n,
  };
  const replica = createTestJReplica({
    name: 'Testnet',
    chainId: 31337,
    contracts: { depository, entityRegistry: `0x${'22'.repeat(20)}`, account: `0x${'33'.repeat(20)}`, clauseEvaluator: `0x${'44'.repeat(20)}` },
    tokenRegistry: [usdc],
  });
  replica.blockNumber = 42n;
  const env = { state: { jReplicas: new Map([['Testnet', replica]]) } } as unknown as RuntimeReplica;

  const tx = buildRegisteredTokenCursorTx(
    { tokenId: 10n, tokenType: 1n, contractAddress: shares.address, externalTokenId: 0n },
    depository,
    31337,
    [usdc, shares],
  );
  expect(() => validateRuntimeTx(tx, 'TEST_RT')).not.toThrow();

  applyWatcherJurisdictionCursor(env, tx.data);
  expect(replica.blockNumber).toBe(42n);
  expect(replica.tokenRegistry).toEqual([usdc, shares]);

  // Exact duplicate TokenRegistered cursor tx is idempotent.
  applyWatcherJurisdictionCursor(env, tx.data);
  expect(replica.tokenRegistry).toEqual([usdc, shares]);

  // Forged log address that does not match Depository metadata fails closed.
  expect(() => buildRegisteredTokenCursorTx(
    { tokenId: 10n, tokenType: 1n, contractAddress: `0x${'cc'.repeat(20)}`, externalTokenId: 0n },
    depository,
    31337,
    [usdc, shares],
  )).toThrow(/J_TOKEN_REGISTERED_METADATA_MISMATCH/);

  // Conflicting metadata for an already committed tokenId fails closed.
  expect(() => applyWatcherJurisdictionCursor(env, {
    depositoryAddress: depository,
    chainId: 31337,
    blockNumber: 0,
    registeredTokens: [{ ...shares, decimals: 6 }],
  })).toThrow(/J_TOKEN_REGISTRY_CONFLICT/);

  // Changed contract address for an already committed tokenId still fails closed.
  expect(() => applyWatcherJurisdictionCursor(env, {
    depositoryAddress: depository,
    chainId: 31337,
    blockNumber: 0,
    registeredTokens: [{ ...shares, address: `0x${'dd'.repeat(20)}` }],
  })).toThrow(/J_TOKEN_REGISTRY_CONFLICT/);

  // Renamed symbol/name for an already committed tokenId is accepted and keeps committed display text.
  applyWatcherJurisdictionCursor(env, {
    depositoryAddress: depository,
    chainId: 31337,
    blockNumber: 0,
    registeredTokens: [{ ...shares, symbol: 'ACME-DIV2', name: 'ACME Dividend Share v2' }],
  });
  expect(replica.tokenRegistry?.find(t => t.tokenId === 10)).toEqual(shares);
});
