import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { handleLendingStateRequest } from '../../../node/api/server/entities/lending';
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
