import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { hashEntityCommand } from '../../../entity/command/command-codec';
import { hasCertifiedEntityFrameProofShape } from '../../../entity/consensus/frame/phase-views';
import type { EntityFrame } from '../../../entity/types';
import { computeJEventRangeDigest, computeJHistoryAnchorClaimDigest } from '../../../jurisdiction/machine/history-consensus';
import { getRuntimeWalDb, tryOpenRuntimeWalDb } from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import { assertStorageFrameHash } from '../../../storage/read/integrity/native-authority';
import { listStorageSnapshotHeights, readStorageFrameRecord, readStorageHead } from '../../../storage/read/read';
import { withStorageConsistentRead } from '../../../storage/runtime-dbs';
import { getPerfMs } from '../../../support/time';
import { hashHostedAccountAck } from './ack';
import { HostedWalletRequestError } from './session';

export type HostedFrameLane = 'command' | 'ack' | 'j-event' | 'j-anchor';
export type HostedFrameSubmission = Readonly<{
  entityId: string;
  digest: string;
  frameHash: string;
  signatures: string[];
}>;

export const hostedFrameReceipt = (digest: string, frame: Pick<EntityFrame, 'hash' | 'height'>, runtimeHeight: number) =>
  ({ status: 'committed', digest, frameHash: frame.hash, entityHeight: frame.height, runtimeHeight });

const committedOperationDigest = (frame: EntityFrame, lane: HostedFrameLane, entityId: string): string | undefined => {
  const [tx] = frame.txs;
  // A queued settlement Hanko uses the exact certified Entity frame as its
  // receipt identity because the frame carries only derived Account work.
  if (lane === 'ack' && frame.txs.length === 0) return frame.hash;
  if (frame.txs.length !== 1) return undefined;
  if (lane === 'command' && tx?.type === 'entityCommand') return hashEntityCommand(tx.data);
  if (lane === 'ack' && tx?.type === 'accountInput' && (accountInputAck(tx.data) || accountInputProposal(tx.data))) return hashHostedAccountAck(tx.data);
  if (lane === 'j-event' && tx?.type === 'j_event' && frame.jPrefixCertificate) {
    return computeJEventRangeDigest(frame.jPrefixCertificate.jurisdictionRef, {
      entityId, signerId: tx.data.from, ...tx.data,
    });
  }
  if (lane === 'j-anchor' && tx?.type === 'j_anchor') {
    return computeJHistoryAnchorClaimDigest(tx.data.jurisdictionRef, {
      ...tx.data, entityId, signerId: tx.data.from,
    });
  }
  return undefined;
};

/** Recovery reads the same retained WAL as EVM attempt inspection. A duplicate
 * Entity frame is a consensus no-op and never enters a later applied input. */
export const readHostedFrameReceipt = async (
  env: RuntimeReplica, signerId: string, lane: HostedFrameLane, submission: HostedFrameSubmission,
) => withStorageConsistentRead(env, async () => {
  if (!await tryOpenRuntimeWalDb(env)) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const db = getRuntimeWalDb(env);
  const head = await readStorageHead(db);
  if (!head?.latestHeight) return null;
  const deadline = getPerfMs() + 3_000;
  const snapshots = await listStorageSnapshotHeights(db);
  const oldest = snapshots.find(height => height <= head.latestSnapshotHeight) ?? 1;
  for (let height = head.latestHeight; height >= oldest; height--) {
    if (getPerfMs() >= deadline) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_RECEIPT_LOOKUP_PENDING');
    const record = await readStorageFrameRecord(db, height);
    if (!record) throw new Error(`STORAGE_VERIFY_FRAME_MISSING: height=${height}`);
    const frame = record.runtimeInput.entityInputs.find(input =>
      input.entityId === submission.entityId && input.signerId === signerId && input.proposedFrame?.hash === submission.frameHash,
    )?.proposedFrame;
    if (!frame || !hasCertifiedEntityFrameProofShape(frame)) continue;
    assertStorageFrameHash(record);
    if (committedOperationDigest(frame, lane, submission.entityId) !== submission.digest) return null;
    const original = frame.collectedSigs.get(signerId);
    if (original?.length !== submission.signatures.length || !original.every((sig, pos) => sig === submission.signatures[pos])) {
      throw new HostedWalletRequestError(403, 'HOSTED_FRAME_SIGNATURE_REJECTED');
    }
    return hostedFrameReceipt(submission.digest, frame, record.height);
  }
  return null;
});
