import { createEmptyEnv } from "../../../runtime";
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from "../../../account/crypto";
import { describe, expect, test } from 'bun:test';
import {
  collectQueuedSwapOfferIds,
  hasLocalRuntimeWork,
  hasPendingRuntimeWork,
  hasQueuedExtendCredit,
  hasQueuedOpenAccount,
  summarizeRuntimeQuiescence,
} from '../../../node/orchestrator/mesh/mesh-common';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { hashEntityCommand, hashEntityCommandTxs, signedEntityCommandTx } from '../../../entity/command/command-codec';
import type { EntityTx } from '../../../types/entity-tx';
import type { RuntimeReplica } from '../../../runtime/types';

const entityId = '0x1111111111111111111111111111111111111111111111111111111111111111';
const counterpartyId = '0x2222222222222222222222222222222222222222222222222222222222222222';

describe('mesh queued work detection', () => {
  test('keeps bootstrap settled behind an in-flight runtime frame after its mempool drains', () => {
    const env = {
      infrastructure: { processingPromise: new Promise<void>(() => {}) },
      runtimeMempool: { runtimeTxs: [], entityInputs: [] },
      state: {
  eReplicas: new Map(),
  jReplicas: new Map(),
      },
    } as unknown as RuntimeReplica;

    expect(hasPendingRuntimeWork(env)).toBe(true);
    expect(hasLocalRuntimeWork(env)).toBe(true);
  });

  test('lets preserved bootstrap run behind an outbox retained for an offline peer', () => {
    // Production a5075ad87: restored H1 republished one committed Account frame
    // to an offline user. The mesh loop gated on the outbox never reached the
    // reserve refill, so reset waited for targetMet forever.
    const env = {
      pendingNetworkOutputs: [{ entityId: counterpartyId, runtimeId: '0xd56742719dd4d9884ac462fe803d0a5472146de2' }],
      runtimeMempool: { runtimeTxs: [], entityInputs: [] },
      state: { eReplicas: new Map(), jReplicas: new Map() },
    } as unknown as RuntimeReplica;

    expect(hasLocalRuntimeWork(env)).toBe(false);
    // Quiescence still reports the undelivered committed outbox.
    expect(hasPendingRuntimeWork(env)).toBe(true);
    expect(summarizeRuntimeQuiescence(env).pendingRuntimeWork).toBe(1);
  });

  test('treats openAccount queued in runtime mempool as pending work', () => {
    const env = {
      runtimeMempool: {
        runtimeTxs: [],
        entityInputs: [{
          entityId,
          signerId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          entityTxs: [{
            type: 'openAccount',
            data: {
              targetEntityId: counterpartyId,
              tokenId: 1,
              creditAmount: 100n,
            },
          }],
        }],
      },
      state: {
  eReplicas: new Map(),
      },
    } as unknown as RuntimeReplica;

    expect(hasQueuedOpenAccount(env, entityId, counterpartyId)).toBe(true);
    expect(hasQueuedOpenAccount(env, entityId, `${counterpartyId.slice(0, -1)}3`)).toBe(false);
  });

  test('treats extendCredit queued in runtime mempool as pending work', () => {
    const env = {
      runtimeMempool: {
        runtimeTxs: [],
        entityInputs: [{
          entityId,
          signerId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          entityTxs: [{
            type: 'extendCredit',
            data: {
              counterpartyEntityId: counterpartyId,
              tokenId: 2,
              amount: '1000',
            },
          }],
        }],
      },
      state: {
  eReplicas: new Map(),
      },
    } as unknown as RuntimeReplica;

    expect(hasQueuedExtendCredit(env, entityId, counterpartyId, 2, 1000n)).toBe(true);
    expect(hasQueuedExtendCredit(env, entityId, counterpartyId, 2, 1001n)).toBe(false);
    expect(hasQueuedExtendCredit(env, entityId, counterpartyId, 3, 1000n)).toBe(false);
  });

  test('finds bootstrap work nested in a signed collective proposal already in replica mempool', () => {
    const seed = 'mesh-queued-signed-collective';
    const signingEnv = createEmptyEnv(seed);
    const author = deriveSignerAddressSync(seed, '1');
    registerSignerKey(signingEnv, author, deriveSignerKeySync(seed, '1'));
    const collectiveTxs: EntityTx[] = [{
      type: 'openAccount',
      data: { targetEntityId: counterpartyId, tokenId: 2, creditAmount: 1000n },
    }, {
      type: 'extendCredit',
      data: { counterpartyEntityId: counterpartyId, tokenId: 2, amount: 1000n },
    }, {
      type: 'placeSwapOffer',
      data: {
        counterpartyEntityId: counterpartyId,
        offerId: 'nested-mm-offer',
        giveTokenId: 1,
        giveAmount: 100n,
        wantTokenId: 2,
        wantAmount: 200n,
      },
    }];
    const proposal = buildCollectiveEntityProposalTx(author, collectiveTxs);
    const commandTxs = [proposal];
    const command = {
        version: 1 as const,
        entityId,
        stackKey: `0x${'01'.repeat(32)}`,
        boardHash: `0x${'02'.repeat(32)}`,
        boardEpoch: 0,
        authorSignerId: author,
        authorSigner: author,
        nonce: 1n,
        txsHash: hashEntityCommandTxs(commandTxs),
        txs: commandTxs,
    };
    const signedCommand = signedEntityCommandTx({ ...command,
      signature: signAccountFrame(signingEnv, author, hashEntityCommand(command)),
    });
    const env = {
      runtimeMempool: { runtimeTxs: [], entityInputs: [] },
      state: {
  eReplicas: new Map([[`${entityId}:${author}`, { entityId, mempool: [signedCommand] }]]),
      },
    } as unknown as RuntimeReplica;

    expect(hasQueuedOpenAccount(env, entityId, counterpartyId)).toBe(true);
    expect(hasQueuedExtendCredit(env, entityId, counterpartyId, 2, 1000n)).toBe(true);
    expect(collectQueuedSwapOfferIds(env, entityId, counterpartyId).has('nested-mm-offer')).toBe(true);
  });

  test('collects placeSwapOffer queued in runtime mempool before account consensus sees it', () => {
    const env = {
      runtimeMempool: {
        runtimeTxs: [],
        entityInputs: [{
          entityId,
          signerId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          entityTxs: [{
            type: 'placeSwapOffer',
            data: {
              counterpartyEntityId: counterpartyId,
              offerId: 'mm-queued-ask-1',
              giveTokenId: 1,
              giveAmount: 100n,
              wantTokenId: 2,
              wantAmount: 200n,
            },
          }],
        }],
      },
      state: {
  eReplicas: new Map(),
      },
    } as unknown as RuntimeReplica;

    expect([...collectQueuedSwapOfferIds(env, entityId, counterpartyId)]).toEqual(['mm-queued-ask-1']);
  });
});
