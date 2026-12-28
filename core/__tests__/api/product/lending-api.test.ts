import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { handleLendingStateRequest } from '../../../node/api/server/entities/lending';
import { decodeLendingState } from '../../../node/api/lending/wallet';
import type { RuntimeReplica } from '../../../runtime/types';

const entity = (byte: string): string => `0x${byte.repeat(32)}`;
const HUB = entity('11');
const USER = entity('22');
const SIGNER = `0x${'33'.repeat(20)}`;

describe('lending API boundary', () => {
  test('GET exposes committed hub lending state', async () => {
    const env = {
      state: {
  eReplicas: new Map([[`${HUB}:${SIGNER}`, {
          entityId: HUB,
          signerId: SIGNER,
          entityEncPubKey: '',
          state: {
            entityId: HUB,
            lending: { savings: new Map(), loans: new Map() },
          },
        }]]),
      },
    } as unknown as RuntimeReplica;
    const request = new Request(`http://xln.local/api/lending/state?hubEntityId=${HUB}&userEntityId=${USER}&tokenId=1`);
    const askedAt = Date.now();
    const response = await handleLendingStateRequest({ req: request, env, headers: {}, activeHubEntityIds: [HUB] });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ success: true, hubEntityId: HUB, savings: [], loans: [] });
    expect(body.now).toBeGreaterThanOrEqual(askedAt);
    expect(body).not.toHaveProperty('totals');
    expect(decodeLendingState(body, { hubEntityId: HUB, tokenId: 1 }).totalsByToken).toEqual([
      { tokenId: 1, savingsPrincipalAmount: 0n, loanPrincipalAmount: 0n, activePrincipalAmount: 0n },
    ]);
    const all = await handleLendingStateRequest({
      req: new Request(`http://xln.local/api/lending/state?hubEntityId=${HUB}`), env, headers: {}, activeHubEntityIds: [HUB],
    });
    expect(all.status).toBe(200);
    const empty = await all.json();
    expect(empty).not.toHaveProperty('totals');
    expect(decodeLendingState(empty, { hubEntityId: HUB }).totalsByToken).toEqual([]);
  });

  test('rejects malformed, fractional, scientific, zero, and unsafe tokenId query values', async () => {
    const env = {
      state: {
        eReplicas: new Map([[`${HUB}:${SIGNER}`, {
          entityId: HUB,
          signerId: SIGNER,
          entityEncPubKey: '',
          state: {
            entityId: HUB,
            lending: { savings: new Map(), loans: new Map() },
          },
        }]]),
      },
    } as unknown as RuntimeReplica;
    for (const rawTokenId of ['', '0', '-1', '1.9', '1e2', '01', ' 1', '+1', '65536', '9007199254740993']) {
      const request = new Request(
        `http://xln.local/api/lending/state?hubEntityId=${HUB}&userEntityId=${USER}&tokenId=${encodeURIComponent(rawTokenId)}`,
      );
      const response = await handleLendingStateRequest({ req: request, env, headers: {}, activeHubEntityIds: [HUB] });
      expect(response.status).toBe(400);
    }
  });

  test('unauthenticated POST mutation routes are absent', () => {
    for (const path of [
      'core/node/api/server/index.ts',
      'core/node/orchestrator/hub-node.ts',
      'core/node/orchestrator/hub/node/hub-http.ts',
      'core/node/orchestrator/orchestrator.ts',
    ]) {
      const source = readFileSync(path, 'utf8');
      expect(source).not.toContain("pathname === '/api/lending/offer'");
      expect(source).not.toContain("pathname === '/api/lending/borrow'");
      expect(source).not.toContain("pathname === '/api/lending/repay'");
    }
  });
});
