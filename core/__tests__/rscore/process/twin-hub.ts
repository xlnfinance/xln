/**
 * Shared twin-engine harness driving the same Entity+Account step through both
 * TypeScript and the resident Rust process (`xlnrs`), then restarting both from
 * the exact checkpoint.
 */
import { expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { deriveSignerAddressSync, deriveSignerKeySync } from '../../../account/crypto';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { requireAccountClauseEvaluatorAddress } from '../../../account/consensus/helpers';
import { accountInputAck, accountInputDisputeHanko, accountInputProposal } from '../../../account/consensus/flush';
import type { EntityState } from '../../../entity/types';
import { prepareRscoreCheckpointStorage } from '../../../node/storage/schema/rscore/checkpoint';
import { projectPortableAccountDoc } from '../../../node/storage/read/projections';
import { materializeRscoreAccountReplica } from '../../../rscore/checkpoint/account-materializer';
import { resolveRscoreWaveAccount } from '../../../rscore/checkpoint/wave-checkpoint-decode';
import { RSCORE_PROTOCOL_FINGERPRINT, RscoreProcessClient } from '../../../rscore/client';
import { entityDeterministicContextWire, type RscoreEntityRound } from '../../../rscore/entity/round-wire';
import { entityOwnedSectionDigests, entitySnapshotWire } from '../../../rscore/entity/snapshot-wire';
import type { RscoreWireValue } from '../../../rscore/process-wire-value';
import { accountConsensusWire, accountEnvelopeWire, accountSeedWire, accountTxWire, hexToWireBytes, swapMarketPolicyWire } from '../../../rscore/shadow-wire';
import type { AccountDisputeHanko, AccountInput, AccountReplica } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { deliver, type Net, restart, type Sent } from '../../helpers/consensus/entity-net';

export const BINARY = join(import.meta.dir, '../../../../rscore/target/release/xlnrs');

if (!existsSync(BINARY) && process.env['XLN_RSCORE_REQUIRE_BINARY'] === '1') {
  throw new Error(`RSCORE_BINARY_MISSING:${BINARY}`);
}

export type TwinRoundCheck = (ctx: Readonly<{
  before: EntityState;
  after: EntityState;
  round: RscoreEntityRound;
  replies: readonly Sent[];
}>) => void;

type InputRow = Parameters<RscoreProcessClient['entityRound']>[0]['inboundRows'][number];

const word = (value: string): Uint8Array => hexToWireBytes(value, 32, 'TWIN_HUB_TEST');
const hanko = (value: string | undefined): Uint8Array => Buffer.from(value!.slice(2), 'hex');
const disputeWire = (proof: AccountDisputeHanko | undefined): RscoreWireValue => proof === undefined
  ? null
  : [hanko(proof.hanko), word(proof.hash), word(proof.proofBodyHash), proof.proofNonce, proof.proposerIsLeft];

const inputRow = (input: AccountInput, operationIndex: number): InputRow => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  if (!ack && !proposal) throw new Error(`TWIN_HUB_TEST_INPUT:${input.kind}`);
  const ackWire = ack ? [ack.height, word(ack.frameHash), hanko(ack.frameHanko), disputeWire(ack.disputeHanko)] : null;
  const frame = proposal?.frame;
  const kind = frame
    ? [0, ackWire, [
        [frame.height, frame.timestamp, frame.jHeight, frame.accountTxs.map(accountTxWire), frame.prevFrameHash, word(frame.accountStateRoot), word(frame.stateHash)],
        hanko(proposal.frameHanko), disputeWire(proposal.disputeHanko),
      ], input.kind === 'ack_frame' ? input.openingRefusal ?? null : null]
    : [1, ackWire];
  return [operationIndex, word(input.fromEntityId), [
    word(input.fromEntityId), word(input.toEntityId),
    [input.domain.chainId, hexToWireBytes(input.domain.depositoryAddress, 20, 'TWIN_HUB_TEST')],
    [input.disputeConfig.leftResponseSeconds, input.disputeConfig.rightResponseSeconds],
    word(input.watchSeed), kind,
  ], null, [null, null]];
};

export const accountInputs = (txs: readonly EntityTx[]): AccountInput[] =>
  txs.flatMap(tx => tx.type === 'accountInput' ? [tx.data] : []);

/** Both engines may spell an empty optional map differently: compare the state by its root. */
const exact = (account: AccountReplica) => {
  const { state: _state, ...shell } = projectPortableAccountDoc(account);
  return { shell, stateRoot: computeAccountStateRoot(account.state) };
};

export const proofOf = (sent: readonly Sent[]): AccountDisputeHanko[] => sent.flatMap(({ txs }) =>
  accountInputs(txs).flatMap(input => accountInputDisputeHanko(input) ?? []));

/** One Hub in both engines. Every step must leave them with the same roots. */
export class TwinHub {
  #client: RscoreProcessClient | undefined;
  readonly #directory = mkdtempSync(join(tmpdir(), 'xln-twin-hub-'));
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

  /** Run one Hub step in both engines, compare roots and materialized state, then restart both. */
  async step(
    runTs: () => Promise<Sent[]>,
    sent: readonly Sent[],
    timestamp: number,
    check?: TwinRoundCheck,
  ): Promise<Sent[]> {
    const { hub } = this.net;
    const before = hub.replica.state;
    const replies = await runTs();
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
    check?.({ before, after, round, replies });
    if (before.accounts.rootHash() !== after.accounts.rootHash()) {
      expect(round.outbound.postAccounts.length).toBeGreaterThan(0);
    }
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

  /** Both Hubs take the same inbound input, then both restart from what they stored. */
  receive(sent: readonly Sent[], timestamp: number, check?: TwinRoundCheck): Promise<Sent[]> {
    return this.step(() => deliver(this.net, sent, timestamp), sent, timestamp, check);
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
