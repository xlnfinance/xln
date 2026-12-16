/**
 * The Rust Hub refuses a frame that came too late exactly as the TypeScript Hub
 * does: same signed answer, same roots, and the same Account after a restart.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { deriveSignerAddressSync, deriveSignerKeySync } from '../../../account/crypto';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { requireAccountClauseEvaluatorAddress } from '../../../account/consensus/helpers';
import { accountInputAck, accountInputDisputeHanko, accountInputProposal } from '../../../account/consensus/flush';
import { prepareRscoreCheckpointStorage } from '../../../node/storage/schema/rscore/checkpoint';
import { projectPortableAccountDoc } from '../../../node/storage/read/projections';
import { materializeRscoreAccountReplica } from '../../../rscore/checkpoint/account-materializer';
import { resolveRscoreWaveAccount } from '../../../rscore/checkpoint/wave-checkpoint-decode';
import { RSCORE_PROTOCOL_FINGERPRINT, RscoreProcessClient } from '../../../rscore/client';
import { entityDeterministicContextWire, type RscoreEntityRound } from '../../../rscore/entity/round-wire';
import { entityOwnedSectionDigests, entitySnapshotWire } from '../../../rscore/entity/snapshot-wire';
import type { RscoreWireValue } from '../../../rscore/process-wire-value';
import { accountConsensusWire, accountEnvelopeWire, accountSeedWire, accountTxWire, hexToWireBytes, swapMarketPolicyWire } from '../../../rscore/shadow-wire';
import type { AccountDisputeHanko, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { accountOf, balance, deliver, local, type Net, openNet, propose, restart, type Sent, START } from '../../helpers/consensus/entity-net';

const BINARY = join(import.meta.dir, '../../../../rscore/target/release/xlnrs');
/** First receiver clock that refuses a lending offer signed at START + 1. */
const LATE = START + 1 + 30_001;

type InputRow = Parameters<RscoreProcessClient['entityRound']>[0]['inboundRows'][number];

const word = (value: string): Uint8Array => hexToWireBytes(value, 32, 'REFUSED_FRAME_TEST');
const hanko = (value: string | undefined): Uint8Array => Buffer.from(value!.slice(2), 'hex');
const disputeWire = (proof: AccountDisputeHanko | undefined): RscoreWireValue => proof === undefined
  ? null
  : [hanko(proof.hanko), word(proof.hash), word(proof.proofBodyHash), proof.proofNonce, proof.proposerIsLeft];

const inputRow = (input: AccountInput, operationIndex: number): InputRow => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  if (!ack && !proposal) throw new Error(`REFUSED_FRAME_TEST_INPUT:${input.kind}`);
  const ackWire = ack ? [ack.height, word(ack.frameHash), hanko(ack.frameHanko), disputeWire(ack.disputeHanko)] : null;
  const frame = proposal?.frame;
  const kind = frame
    ? [0, ackWire, [
        [frame.height, frame.timestamp, frame.jHeight, frame.accountTxs.map(accountTxWire), frame.prevFrameHash, word(frame.accountStateRoot), word(frame.stateHash)],
        hanko(proposal.frameHanko), disputeWire(proposal.disputeHanko),
      ]]
    : [1, ackWire];
  return [operationIndex, word(input.fromEntityId), [
    word(input.fromEntityId), word(input.toEntityId),
    [input.domain.chainId, hexToWireBytes(input.domain.depositoryAddress, 20, 'REFUSED_FRAME_TEST')],
    [input.disputeConfig.leftResponseSeconds, input.disputeConfig.rightResponseSeconds],
    word(input.watchSeed), kind,
  ], null, [null, null]];
};

const accountInputs = (txs: readonly EntityTx[]): AccountInput[] =>
  txs.flatMap(tx => tx.type === 'accountInput' ? [tx.data] : []);

/** Both engines may spell an empty optional map differently: compare the state by its root. */
const exact = (account: AccountReplica) => {
  const { state: _state, ...shell } = projectPortableAccountDoc(account);
  return { shell, stateRoot: computeAccountStateRoot(account.state) };
};

const proofOf = (sent: readonly Sent[]): AccountDisputeHanko[] => sent.flatMap(({ txs }) =>
  accountInputs(txs).flatMap(input => accountInputDisputeHanko(input) ?? []));

/** One Hub in both engines. Every step must leave them with the same roots. */
class TwinHub {
  #client: RscoreProcessClient | undefined;
  readonly #directory = mkdtempSync(join(tmpdir(), 'xln-refused-frame-'));
  readonly #storage = new Level<Buffer, Buffer>(this.#directory, { keyEncoding: 'buffer', valueEncoding: 'buffer' });

  constructor(readonly net: Net) {}

  async open(): Promise<void> {
    await this.#storage.open();
    const { env, hub } = this.net;
    const client = await this.#hello();
    await client.bootstrapAccounts(0, [...hub.replica.state.accounts].map(([peer, account]) => accountSeedWire(
      hub.id, peer, account.state, accountEnvelopeWire(account), accountConsensusWire(account),
      requireAccountClauseEvaluatorAddress(env.state, account.state),
    )), true);
    expect((await client.bootstrapEntity(entitySnapshotWire(hub.replica.state))).accountsRoot).toBe(hub.replica.state.accounts.rootHash());
  }

  async #hello(): Promise<RscoreProcessClient> {
    this.#client?.kill();
    this.#client = new RscoreProcessClient(BINARY, {
      engineGeneration: Buffer.alloc(8, 0xa1), runtimeId: Buffer.alloc(20, 0x11), sessionId: Buffer.alloc(16, 0x21),
    });
    const { env: { runtimeSeed }, hub: { signer } } = this.net;
    const slot = ['1', '2'].find(candidate => deriveSignerAddressSync(runtimeSeed!, candidate).toLowerCase() === signer)!;
    await this.#client.hello(4, swapMarketPolicyWire(), { privateKey: deriveSignerKeySync(runtimeSeed!, slot), signerId: signer });
    return this.#client;
  }

  /** Both Hubs take the same input, then both restart from what they stored. */
  async receive(sent: readonly Sent[], timestamp: number): Promise<Sent[]> {
    const { net } = this;
    const { hub } = net;
    const before = hub.replica.state;
    const replies = await deliver(net, sent, timestamp);
    const after = hub.replica.state;
    expect(after.height).toBe(before.height + 1);
    const round = await this.#client!.entityRound({
      ownerEntityId: word(hub.id),
      expectedAccountsRoot: word(before.accounts.rootHash()),
      inboundTimestamp: timestamp,
      inboundJHeight: before.lastFinalizedJHeight,
      inboundRows: accountInputs(sent.flatMap(({ txs }) => txs)).map(inputRow),
      owningEntityIsHub: before.hubRebalanceConfig !== undefined,
      entityHeight: after.height,
      outboundTimestamp: timestamp,
      outboundJHeight: after.lastFinalizedJHeight,
      checkpointDue: true,
      postAccounts: true,
      context: entityDeterministicContextWire(before, {
        version: 1, proposerReplicaId: `${hub.id}:${hub.signer}`, entityId: hub.id, proposerSignerId: hub.signer,
        parentFrameHash: before.prevFrameHash!, height: after.height, gossipProfiles: [], peerAssertions: [],
        htlc: { version: 1, entries: [], originated: [] },
      }, before.config.jurisdiction?.name),
    });
    expect(round.outbound.accountsRoot).toBe(after.accounts.rootHash());
    expect(round.ownedSections).toEqual(entityOwnedSectionDigests(after));
    expect(round.inbound.applied.flatMap(({ verdict }) =>
      verdict.kind === 'ackFrameApplied' && verdict.frameVerdict.kind === 'frameRefused' ? [verdict.frameVerdict.hash] : [],
    )).toEqual(proofOf(replies).map(({ hash }) => hash));
    for (const row of round.outbound.postAccounts) {
      const [previous, current] = [before.accounts.get(row.accountId)!, after.accounts.get(row.accountId)!];
      const { account } = materializeRscoreAccountReplica(
        { sessionOwnerEntityId: hub.id, expectedSignerId: hub.signer }, row.accountId,
        resolveRscoreWaveAccount(row, previous), current, { freshHashesToSign: [] },
      );
      expect(exact(account)).toEqual(exact(current));
    }
    await this.#restart(round);
    return replies;
  }

  async #restart({ outbound: { checkpoint } }: RscoreEntityRound): Promise<void> {
    const { hub, user, payer } = this.net;
    const { puts, dels, exactCheckpoints } = await prepareRscoreCheckpointStorage(this.#storage, [{
      ownerEntityId: hub.id, protocolFingerprint: `0x${RSCORE_PROTOCOL_FINGERPRINT.toString('hex')}`, checkpoint: checkpoint!,
    }]);
    await this.#storage.batch([
      ...dels.map(key => ({ type: 'del' as const, key })), ...puts.map(({ key, value }) => ({ type: 'put' as const, key, value })),
    ]);
    const [stored] = exactCheckpoints;
    const client = await this.#hello();
    await client.restoreExact(stored!.restoreToken, stored!.accounts);
    for (const peer of [user, payer]) restart(hub, peer);
    expect((await client.bootstrapEntity(entitySnapshotWire(hub.replica.state))).accountsRoot).toBe(hub.replica.state.accounts.rootHash());
  }

  async close(): Promise<void> {
    this.#client?.kill();
    await this.#storage.close();
    rmSync(this.#directory, { recursive: true, force: true });
  }
}

describe.skipIf(!existsSync(BINARY))('a Rust Hub that refuses a stale frame', () => {
  const fundTx = ({ hub, user }: Net): AccountTx => ({ type: 'lending_fund', data: {
    positionId: 'lend-1111111111111111', lenderEntityId: user.id, hubEntityId: hub.id, tokenId: 1, amount: 100n, termId: 'demand', interestBps: 500,
  } });

  const withTwin = async (userIsLeft: boolean, run: (net: Net, twin: TwinHub) => Promise<void>): Promise<void> => {
    const net = await openNet(userIsLeft);
    const twin = new TwinHub(net);
    try {
      await twin.open();
      await run(net, twin);
    } finally {
      await twin.close();
    }
  };
  /** Every later message reaches both Hubs, until all sides are silent. */
  const settleTwin = async (net: Net, twin: TwinHub, first: readonly Sent[], timestamp: number): Promise<void> => {
    for (let [wave, round] = [[...first], 0]; wave.length > 0; round += 1) {
      expect(round).toBeLessThan(12);
      const [forHub, others] = [wave.filter(({ to }) => to === net.hub.id), wave.filter(({ to }) => to !== net.hub.id)];
      const replies = await deliver(net, others, timestamp + round);
      for (const message of forHub) replies.push(...await twin.receive([message], timestamp + round));
      wave = replies;
    }
  };

  test.each([{ userIsLeft: false }, { userIsLeft: true }])('and has no frame of its own commits the next one: %p', ({ userIsLeft }) =>
    withTwin(userIsLeft, async (net, twin) => {
      const { hub, user } = net;
      const refused = await twin.receive(await propose(net, user, hub, [fundTx(net)], START + 1), LATE);
      expect([refused.length, proofOf(refused).length]).toEqual([1, 1]);
      expect(accountOf(hub, user).currentDisputeProofHanko).toBeUndefined();
      await settleTwin(net, twin, refused, LATE + 1);
      expect(accountOf(hub, user).state.subcontracts?.size).toBe(1);
    }));

  // The Hub is RIGHT here. The payment that it forwarded is in flight.
  test('keeps its own frame, and gives it up only to a higher proof of LEFT', () =>
    withTwin(true, async (net, twin) => {
      const { hub, user, payer } = net;
      const stale = await propose(net, user, hub, [fundTx(net)], START + 1);
      const routed = await local(net.env, payer, [{ type: 'directPayment', data: {
        targetEntityId: user.id, tokenId: 1, amount: 5n, route: [payer.id, hub.id, user.id], deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
      } }], START + 2);
      const before = balance(hub, user);
      const forwarded = await twin.receive(routed, START + 3);
      const own = accountOf(hub, user).pendingFrame!;
      expect(own.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);
      const refused = await twin.receive(stale, LATE);
      expect([proofOf(refused).length, accountOf(hub, user).pendingFrame?.stateHash]).toEqual([1, own.stateHash]);
      await settleTwin(net, twin, [...forwarded.filter(({ to }) => to === payer.id), ...refused], LATE + 1);
      expect([balance(hub, user), accountOf(hub, user).state.subcontracts?.size]).toEqual([before - 5n + 100n, 1]);
      expect(accountOf(hub, user).pendingFrame).toBeUndefined();
    }));
});
