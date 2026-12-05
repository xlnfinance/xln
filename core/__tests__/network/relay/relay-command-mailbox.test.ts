import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { buildSignedEntityCommand, resolveEntityCommandBoard } from '../../../entity/command';
import { encodeBoard, hashBoard } from '../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import type { ConsensusConfig, EntityState } from '../../../entity/types';
import {
  ackCommittedEntityCommands,
  createEntityCommandMailbox,
  drainEntityCommandsForBoard,
  putSignedEntityCommand,
} from '../../../node/network/relay/command-mailbox';
import { deserializeWsMessage, hashHelloMessage, hashRuntimeWsFrame, type RuntimeWsMessage } from '../../../node/network/p2p/ws-protocol';
import { relayRoute } from '../../../node/network/relay/router';
import { createRelayStore } from '../../../node/network/relay/store';
import { createEmptyEnv } from '../../../runtime';

const makeBoardFixture = (seed: string) => {
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  const dirs = ['1', '2', '3'].map((label) => {
    const id = deriveSignerAddressSync(env.runtimeSeed!, label).toLowerCase();
    registerSignerKey(env, id, deriveSignerKeySync(env.runtimeSeed!, label));
    return id;
  }) as [string, string, string];
  const board: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: 2n,
    validators: dirs,
    shares: Object.fromEntries(dirs.map((d) => [d, 1n])),
  };
  const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
  const state: EntityState = {
    entityId,
    entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
    height: 0,
    timestamp: 1_000,
    nonces: new Map(),
    proposals: new Map(),
    config: board,
    reserves: new Map(),
    accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
    lastFinalizedJHeight: 0,
    profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
    paybook: { entries: new Map(), feesEarned: 0n },
  };
  const resolved = resolveEntityCommandBoard(env, state);
  return { env, state, dirs, boardHash: resolved.boardHash, boardEpoch: resolved.boardEpoch };
};

describe('Relay signed entity command mailbox (offline director voting)', () => {
  test('stores 3 directors offline votes independently, preserves propose-before-vote, dedupes retries, and rejects equivocation', () => {
    const { env, state, dirs, boardHash, boardEpoch } = makeBoardFixture('mailbox-3-dirs');
    const [d1, d2, d3] = dirs;
    const mailbox = createEntityCommandMailbox();

    // Director 2 votes on Tuesday BEFORE proposer's proposal is even drained first.
    const vote2 = buildSignedEntityCommand(env, state, d2, [
      { type: 'vote', data: { proposalId: 'prop_' + 'ab'.repeat(32), voter: d2, choice: 'yes' } },
    ]);
    const propose1 = buildSignedEntityCommand(env, state, d1, [
      { type: 'propose', data: { proposer: d1, action: { type: 'collective_message', data: { message: 'Ship v1.0' } } } },
    ]);
    const vote3 = buildSignedEntityCommand(env, state, d3, [
      { type: 'vote', data: { proposalId: 'prop_' + 'ab'.repeat(32), voter: d3, choice: 'abstain', comment: 'noted' } },
    ]);

    expect(putSignedEntityCommand(mailbox, vote2, 100)).toMatchObject({ ok: true, status: 'stored' });
    expect(putSignedEntityCommand(mailbox, propose1, 200)).toMatchObject({ ok: true, status: 'stored' });
    expect(putSignedEntityCommand(mailbox, vote3, 300)).toMatchObject({ ok: true, status: 'stored' });

    // Duplicate retry is idempotent.
    expect(putSignedEntityCommand(mailbox, structuredClone(vote2), 301)).toMatchObject({ ok: true, status: 'duplicate' });

    // Same (entityId, author, nonce) with modified payload rejects loudly.
    const equivocated = buildSignedEntityCommand(env, state, d2, [
      { type: 'vote', data: { proposalId: 'prop_' + 'ab'.repeat(32), voter: d2, choice: 'no' } },
    ]);
    expect(putSignedEntityCommand(mailbox, equivocated, 302)).toMatchObject({
      ok: false,
      code: 'MAILBOX_COMMAND_EQUIVOCATION',
    });

    // Malformed signature and wrong-signer signature both reject loudly before storing.
    const wrongSigCmd = buildSignedEntityCommand(env, state, d2, [
      { type: 'vote', data: { proposalId: 'prop_' + 'ab'.repeat(32), voter: d2, choice: 'yes' } },
    ]);
    const forged = { ...vote3, signature: wrongSigCmd.signature };
    expect(putSignedEntityCommand(mailbox, forged, 303)).toMatchObject({
      ok: false,
      code: 'MAILBOX_COMMAND_SIGNATURE_INVALID',
    });

    // Drain puts `propose` first regardless of arrival timestamp!
    const drained = drainEntityCommandsForBoard(mailbox, state.entityId, boardHash, boardEpoch, 400);
    expect(drained.map((cmd) => cmd.authorSignerId)).toEqual([d1, d2, d3]);
    expect(drained[0]?.txs[0]?.type).toBe('propose');

    // Ack committed nonces removes d1 and d2, leaving d3 pending.
    expect(ackCommittedEntityCommands(mailbox, state.entityId, new Map([[d1, 1n], [d2, 1n]]))).toBe(2);
    expect(drainEntityCommandsForBoard(mailbox, state.entityId, boardHash, boardEpoch, 401).map((c) => c.authorSignerId))
      .toEqual([d3]);

    // Stale boardEpoch prunes remaining entries automatically.
    expect(drainEntityCommandsForBoard(mailbox, state.entityId, boardHash, boardEpoch + 1, 402)).toEqual([]);
  });

  test('routes authenticated entity_command_mailbox put/drain/ack messages and rejects unauthenticated sockets', async () => {
    const { env, state, dirs, boardHash, boardEpoch } = makeBoardFixture('mailbox-ws-route');
    const [d1] = dirs;
    const cmd = buildSignedEntityCommand(env, state, d1, [
      { type: 'chat', data: { from: d1, message: 'offline board resolution' } },
    ]);
    const store = createRelayStore(`0x${'99'.repeat(20)}`);
    const sent: Uint8Array[] = [];
    const ws = { label: 'dir1', readyState: 1 };
    const config = {
      store,
      localRuntimeId: store.serverId,
      send: (_socket: unknown, data: Uint8Array) => {
        sent.push(data);
        return data.byteLength;
      },
      consumeHelloChallenge: () => ({ challenge: 'c1', audience: 'wss://relay.test' }),
    };

    // Before hello authentication, mailbox_put fails closed.
    await relayRoute(config, ws, {
      type: 'entity_command_mailbox_put',
      id: 'put-unauth',
      from: d1,
      fromEncryptionPubKey: `0x${'11'.repeat(32)}`,
      entityId: state.entityId,
      payload: cmd,
    });
    const unauthReply = deserializeWsMessage(sent.pop()!);
    expect(unauthReply.type).toBe('error');

    const { signDigest } = await import('../../../account/crypto');
    const encKey = `0x${'22'.repeat(32)}`;
    const audience = 'wss://relay.test';
    const challenge = 'c1';
    const ts = Date.now();
    await relayRoute(config, ws, {
      type: 'hello',
      from: d1,
      fromEncryptionPubKey: encKey,
      timestamp: ts,
      audience,
      challenge,
      auth: {
        nonce: challenge,
        timestamp: ts,
        signature: signDigest(env.runtimeSeed!, '1', hashHelloMessage(d1, encKey, ts, challenge, audience)),
      },
    });
    sent.length = 0;

    let msgClock = ts;
    const sendAuthed = async (msg: RuntimeWsMessage) => {
      msgClock += 1;
      const frame = {
        ...msg,
        auth: {
          nonce: challenge,
          timestamp: msgClock,
          signature: signDigest(env.runtimeSeed!, '1', hashRuntimeWsFrame(msg, audience, challenge, msgClock)),
        },
      };
      await relayRoute(config, ws, frame);
      return deserializeWsMessage(sent.pop()!);
    };

    const putResp = await sendAuthed({
      type: 'entity_command_mailbox_put',
      id: 'put-1',
      from: d1,
      fromEncryptionPubKey: encKey,
      entityId: state.entityId,
      payload: cmd,
    });
    expect(putResp.type).toBe('entity_command_mailbox_response');
    expect(putResp.payload).toMatchObject({ ok: true, status: 'stored' });

    const drainResp = await sendAuthed({
      type: 'entity_command_mailbox_drain',
      id: 'drain-1',
      from: d1,
      fromEncryptionPubKey: encKey,
      entityId: state.entityId,
      payload: { boardHash, boardEpoch },
    });
    expect(drainResp.payload).toMatchObject({ ok: true });
    expect((drainResp.payload as { commands: unknown[] }).commands).toHaveLength(1);

    const ackResp = await sendAuthed({
      type: 'entity_command_mailbox_ack',
      id: 'ack-1',
      from: d1,
      fromEncryptionPubKey: encKey,
      entityId: state.entityId,
      payload: { committedNoncesByAuthor: { [d1]: '1' } },
    });
    expect(ackResp.payload).toMatchObject({ ok: true, removed: 1 });
  });
});
