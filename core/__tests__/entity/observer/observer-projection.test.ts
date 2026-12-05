import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../account/crypto';
import { applyEntityInput } from '../../../entity/consensus';
import {
  applyObservedEntityFrame,
  assertObserverIsolatedFromReplicas,
  verifyObservedEntitySnapshot,
} from '../../../entity/observer/projection';
import { createEntityProposalFixture, deliverBftOutputs } from '../../helpers/entity-proposal-fixture';
import { createEmptyEnv } from '../../../runtime';

describe('Keyless Read-Only Entity Observer Projection', () => {
  test('verifies CommitQC-certified frames, rejects circular forged boards, rejects forks, and isolates from eReplicas', async () => {
    const fixture = createEntityProposalFixture('observer-projection-3of4', 3n, ['1', '2', '3', '4']);
    const { frame, proposer, proposerReplica } = await fixture.buildHonestProposal();
    const v2 = fixture.createValidator('2');
    const v3 = fixture.createValidator('3');
    const nodes = new Map([
      [proposer.signerId.toLowerCase(), { env: proposer.env, replica: proposerReplica }],
      [v2.signerId.toLowerCase(), { env: v2.env, replica: v2.replica }],
      [v3.signerId.toLowerCase(), { env: v3.env, replica: v3.replica }],
    ]);
    const pump = await deliverBftOutputs(nodes, [
      { entityId: fixture.entityId, signerId: v2.signerId, proposedFrame: structuredClone(frame) },
      { entityId: fixture.entityId, signerId: v3.signerId, proposedFrame: structuredClone(frame) },
    ]);
    const committedFrame = pump.allOutputs.find(
      (output) => output.proposedFrame?.hash === frame.hash && Boolean(output.proposedFrame.commitQC),
    )?.proposedFrame;
    if (!committedFrame) throw new Error('TEST_OBSERVER_COMMITTED_FRAME_MISSING');
    const committedState = nodes.get(proposer.signerId.toLowerCase())!.replica.state;

    // Fresh keyless observer runtime has zero validator keys and zero entries in eReplicas.
    const observerEnv = createEmptyEnv('observer-only-runtime');
    observerEnv.quietRuntimeLogs = true;
    assertObserverIsolatedFromReplicas(observerEnv.state.eReplicas, fixture.entityId);

    const authority = { kind: 'lazy' as const, expectedEntityId: fixture.entityId };
    const applied = await applyObservedEntityFrame(
      observerEnv,
      undefined,
      committedFrame,
      committedState.config,
      authority,
    );
    expect(applied.status).toBe('advanced');
    expect(applied.record.height).toBe(1);
    expect(applied.record.bounds).toMatchObject({ mode: 'bft', byzantineTolerance: 1n, crashTolerance: 1n });

    // Idempotent duplicate same-height frame is a noop.
    const duplicate = await applyObservedEntityFrame(
      observerEnv,
      applied.record,
      committedFrame,
      committedState.config,
      authority,
    );
    expect(duplicate.status).toBe('noop');

    // Circular trust attack: attacker crafts a fake self-signed config claiming to own entityId.
    const attackerSigner = deriveSignerAddressSync(observerEnv.runtimeSeed!, '99').toLowerCase();
    registerSignerKey(observerEnv, attackerSigner, deriveSignerKeySync(observerEnv.runtimeSeed!, '99'));
    const attackerConfig = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [attackerSigner],
      shares: { [attackerSigner]: 1n },
    };
    const forgedFrame = structuredClone(committedFrame);
    forgedFrame.hankos = [signAccountFrame(observerEnv, attackerSigner, forgedFrame.hash)];
    delete forgedFrame.commitQC;
    await expect(
      applyObservedEntityFrame(observerEnv, undefined, forgedFrame, attackerConfig, authority),
    ).rejects.toThrow('OBSERVER_LAZY_BOARD_MISMATCH');

    // Fork at same height rejects loudly.
    const forkedFrame = structuredClone(committedFrame);
    forkedFrame.hash = `0x${'ff'.repeat(32)}`;
    await expect(
      applyObservedEntityFrame(observerEnv, applied.record, forkedFrame, committedState.config, authority),
    ).rejects.toThrow('OBSERVER_FRAME_FORK_DETECTED');

    // Snapshot verification binds canonical stateRoot against externally anchored authority.
    const snapshotRecord = await verifyObservedEntitySnapshot(observerEnv, committedState, committedFrame, authority);
    expect(snapshotRecord.height).toBe(1);
    expect(snapshotRecord.stateRoot).toBe(committedFrame.stateRoot);

    const tamperedState = { ...committedState, timestamp: committedState.timestamp + 1 };
    await expect(
      verifyObservedEntitySnapshot(observerEnv, tamperedState, committedFrame, authority),
    ).rejects.toThrow('OBSERVER_SNAPSHOT_STATE_ROOT_MISMATCH');
  });

  test('verifies single-signer 0-RTT entity frames via Hanko proof', async () => {
    const single = createEntityProposalFixture('observer-1of1', 1n, ['1']);
    const proposer = single.createValidator('1');
    const res = await applyEntityInput(proposer.env, proposer.replica, {
      entityId: single.entityId,
      signerId: proposer.signerId,
      entityTxs: [{ type: 'chat', data: { from: proposer.signerId, message: 'audited book entry' } }],
    });
    expect(res.workingReplica.state.height).toBe(1);
    const frame = res.workingReplica.certifiedFrameHead?.frame;
    if (!frame) throw new Error('TEST_SINGLE_SIGNER_FRAME_MISSING');
    const observed = await applyObservedEntityFrame(
      createEmptyEnv('observer-1of1-readonly'),
      undefined,
      frame,
      res.workingReplica.state.config,
      { kind: 'lazy', expectedEntityId: single.entityId },
    );
    expect(observed.status).toBe('advanced');
    expect(observed.record.height).toBe(1);
    expect(observed.record.bounds.mode).toBe('single-signer');
  });
});
