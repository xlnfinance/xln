import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { advanceEntityCommandNonce, buildSignedEntityCommand, removeFromEntityQueue, renumberEntityQueue, signIntoEntityQueue } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import type { ConsensusConfig, EntityReplica } from '../../../entity/types';
import { applyRuntimeInput, createEmptyEnv } from '../../../runtime';
import type { EntityTx } from '../../../types/entity-tx';
import { provisionTestEntityEncryptionKey } from '../../helpers/cross-j';

const setup = (size = 1) => {
  const seed = 'refused-local-command';
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.state.timestamp = 1_000;
  const validators = Array.from({ length: size }, (_, index) => {
    const signer = deriveSignerAddressSync(seed, `seat-${index}`).toLowerCase();
    registerSignerKey(env, signer, deriveSignerKeySync(seed, `seat-${index}`));
    return signer;
  });
  const config: ConsensusConfig = {
    mode: 'proposer-based', threshold: BigInt(size), validators, shares: Object.fromEntries(validators.map(signer => [signer, 1n])),
    jurisdiction: {
      address: `0x${'a1'.repeat(20)}`, name: 'RefusedCommandTest', chainId: 31_337,
      depositoryAddress: `0x${'a2'.repeat(20)}`, entityRegistryAddress: `0x${'a3'.repeat(20)}`,
    },
  };
  const entityId = hashBoard(encodeBoard(config)).toLowerCase();
  const signerId = validators[0]!;
  const replica: EntityReplica = {
    entityId, signerId, mempool: [], isProposer: true,
    state: {
      entityId, height: 0, timestamp: 0, nonces: new Map(), proposals: new Map(), config, reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash), lastFinalizedJHeight: 0,
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' }, paybook: { entries: new Map(), feesEarned: 0n },
      entityEncryptionPublicKey: provisionTestEntityEncryptionKey(env, entityId),
    },
  };
  const key = `${entityId}:${signerId}`;
  env.state.eReplicas.set(key, replica);
  const chat = (message: string): EntityTx => ({ type: 'chat', data: { from: signerId, message } });
  return { env, replica, signerId, chat, current: () => env.state.eReplicas.get(key)! };
};

const fee: EntityTx = { type: 'setHubConfig', data: { routingFeePPM: 777, baseFee: 123n } };
/** No Account and no workspace: only the frame can tell, so the request is signed and then refused. */
const refused: EntityTx = { type: 'settle_approve', data: { counterpartyEntityId: `0x${'77'.repeat(32)}`, workspaceHash: `0x${'78'.repeat(32)}` } };

/** The number and the content of each command, whatever carries it. */
const commands = (txs: readonly EntityTx[]) => txs.flatMap(tx => tx.type !== 'entityCommand' ? [] : [[
  Number(tx.data.nonce),
  ...tx.data.txs.flatMap(inner => inner.type === 'propose' && inner.data.action.type === 'entity_transaction' ? inner.data.action.data.txs : [inner])
    .map(inner => inner.type === 'chat' ? inner.data.message : inner.type),
]]);

const signElsewhere = ({ env, replica, signerId }: ReturnType<typeof setup>, ...txs: EntityTx[]) =>
  txs.reduce<{ state: EntityReplica['state']; signed: EntityTx[] }>(({ state, signed }, tx) => {
    const seat = { ...replica, state, mempool: [], ownCommands: new Set<EntityTx>() };
    signIntoEntityQueue(env, seat, [tx]);
    const [command] = seat.mempool;
    if (command?.type !== 'entityCommand') throw new Error('TEST_COMMAND_MISSING');
    const next = signedEntityCommandTx(buildSignedEntityCommand(env, state, signerId, command.data.txs));
    if (next.type !== 'entityCommand') throw new Error('TEST_COMMAND_MISSING');
    return { state: advanceEntityCommandNonce(state, next.data), signed: [...signed, next] };
  }, { state: replica.state, signed: [] }).signed;

describe('a refused local request', () => {
  test.each([0, 1, 2])('takes no accepted one along when it stands at place %d', async place => {
    const seat = setup();
    const requests = [seat.chat('one'), seat.chat('two')];
    requests.splice(place, 0, refused);
    await applyRuntimeInput(seat.env, { runtimeTxs: [], entityInputs: [{ entityId: seat.replica.entityId, signerId: seat.signerId, entityTxs: requests }] });
    const framed = commands(seat.current().certifiedFrameHead!.frame.txs);
    expect(framed.map(([nonce]) => nonce)).toEqual(framed.map((_, index) => index + 1));
    expect(framed.flatMap(([, ...content]) => content)).toEqual(['one', 'two']);
    expect(seat.current().mempool).toEqual([]);
  });

  test('still falls together with the requests that share its command: a board votes on them as one', async () => {
    const seat = setup();
    await applyRuntimeInput(seat.env, { runtimeTxs: [], entityInputs: [{
      entityId: seat.replica.entityId, signerId: seat.signerId, entityTxs: [seat.chat('one'), refused, fee, seat.chat('two')],
    }] });
    expect(commands(seat.current().certifiedFrameHead!.frame.txs)).toEqual([[1, 'one'], [2, 'two']]);
  });

  test('leaves the number to the next request, also when that one comes in later', () => {
    const { env, replica, chat } = setup();
    signIntoEntityQueue(env, replica, [refused, chat('waits')]);
    const [first] = replica.mempool;
    removeFromEntityQueue(env, replica, tx => tx === first);
    signIntoEntityQueue(env, replica, [...replica.mempool, fee]);
    expect(commands(replica.mempool)).toEqual([[1, 'waits'], [2, 'setHubConfig']]);
  });

  test('runs a request once for each time that somebody asked, when another device signed the same bytes', async () => {
    const seat = setup();
    const elsewhere = signElsewhere(seat, refused, seat.chat('twice'));
    await applyRuntimeInput(seat.env, { runtimeTxs: [], entityInputs: [{
      entityId: seat.replica.entityId, signerId: seat.signerId, entityTxs: [...elsewhere, fee, seat.chat('twice')],
    }] });
    // The command from the other device names a number that is free no more; its bytes are those of the last request here.
    expect(commands(seat.current().certifiedFrameHead!.frame.txs)).toEqual([[1, 'setHubConfig'], [2, 'twice']]);
  });

  test('keeps the own request of two commands with the same bytes at the next admission', () => {
    const seat = setup();
    const { env, replica, chat } = seat;
    signIntoEntityQueue(env, replica, [...signElsewhere(seat, refused, chat('twice')), fee, chat('twice')]);
    const [first] = replica.mempool;
    removeFromEntityQueue(env, replica, tx => tx === first);
    expect(commands(replica.mempool)).toEqual([[2, 'twice'], [1, 'setHubConfig'], [2, 'twice']]);
    signIntoEntityQueue(env, replica, [...replica.mempool, chat('last')]);
    expect(commands(replica.mempool)).toEqual([[1, 'setHubConfig'], [2, 'twice'], [3, 'last']]);
  });

  test('keeps an own command its own when a copy from another device came in behind it', () => {
    const seat = setup();
    const { env, replica, chat } = seat;
    signIntoEntityQueue(env, replica, [refused]);
    const copy = signElsewhere(seat, refused, chat('waits'))[1]!;
    signIntoEntityQueue(env, replica, [...replica.mempool, chat('waits'), copy]);
    const [first] = replica.mempool;
    removeFromEntityQueue(env, replica, tx => tx === first);
    expect(commands(replica.mempool)).toEqual([[1, 'waits']]);
  });

  test('changes no signature on a board of several signers: the commands have left the device', () => {
    const { env, replica, chat } = setup(2);
    signIntoEntityQueue(env, replica, [refused, chat('waits')]);
    const [first, second] = replica.mempool;
    removeFromEntityQueue(env, replica, tx => tx === first);
    expect(replica.mempool).toEqual([second!]);
  });
});

describe('a command that ran ahead of the queue', () => {
  const runAhead = ({ env, replica, signerId, chat }: ReturnType<typeof setup>): void => {
    replica.state = advanceEntityCommandNonce(replica.state, buildSignedEntityCommand(env, replica.state, signerId, [chat('ahead')]));
  };

  test('moves the waiting commands of this seat up, each once', () => {
    const seat = setup();
    signIntoEntityQueue(seat.env, seat.replica, [seat.chat('one'), refused, seat.chat('two')]);
    const waiting = commands(seat.replica.mempool);
    runAhead(seat);
    runAhead(seat);
    renumberEntityQueue(seat.env, seat.replica);
    expect(commands(seat.replica.mempool)).toEqual(waiting.map(([nonce, ...content]) => [Number(nonce) + 2, ...content]));
    expect(seat.replica.ownCommands).toEqual(new Set(seat.replica.mempool));
  });

  test('changes no command from another device: one with a used number is late, the next one still runs', () => {
    const seat = setup();
    const [late, next] = signElsewhere(seat, seat.chat('late'), seat.chat('next'));
    seat.replica.mempool = [late!, next!];
    runAhead(seat);
    renumberEntityQueue(seat.env, seat.replica);
    expect(seat.replica.mempool).toEqual([next!]);
  });

  test('changes nothing on a board of several signers', () => {
    const seat = setup(2);
    signIntoEntityQueue(seat.env, seat.replica, [seat.chat('waits')]);
    const waiting = [...seat.replica.mempool];
    runAhead(seat);
    renumberEntityQueue(seat.env, seat.replica);
    expect(seat.replica.mempool).toEqual(waiting);
  });
});

test('an opening is a command of its own on a board of one, and the requests around it still share theirs', () => {
  const opening = { type: 'openAccount', data: { targetEntityId: `0x${'99'.repeat(32)}`, disputeConfig: { leftDisputeDelay: 5, rightDisputeDelay: 5 } } } as EntityTx;
  for (const [size, expected] of [[1, [2, 1, 2]], [2, [5]]] as const) {
    const { env, replica } = setup(size);
    signIntoEntityQueue(env, replica, [fee, fee, opening, fee, fee]);
    expect(commands(replica.mempool).map(([, ...content]) => content.length)).toEqual([...expected]);
  }
});
