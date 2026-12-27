import { keccak256, toUtf8Bytes } from 'ethers';
import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { getEffectiveEntityInputTxs } from '../../../entity/consensus/output/envelope';
import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import type { RuntimeReplica, RoutedEntityInput } from '../../types';
import { selectMatchedCrossJAccountInputPairs } from '../../delivery/topology/entity-routing';
import { recordRuntimeSecurityIncident } from '../../observability/security-incidents';

type CrossJPairs = ReturnType<typeof selectMatchedCrossJAccountInputPairs>['pairs'];

type CrossJAckLeg = CrossJPairs[number]['sourceAccountFrame'];

const findMatchingAckTxIndex = (output: RoutedEntityInput, leg: CrossJAckLeg): number => {
  if (output.entityId.toLowerCase() !== leg.counterpartyEntityId.toLowerCase()) return -1;
  return (output.entityTxs ?? []).findIndex(tx => {
    if (tx.type !== 'accountInput') return false;
    const ack = accountInputAck(tx.data);
    return Boolean(
      ack &&
      tx.data.fromEntityId.toLowerCase() === leg.entityId.toLowerCase() &&
      tx.data.toEntityId.toLowerCase() === leg.counterpartyEntityId.toLowerCase() &&
      ack.height === leg.height &&
      String(ack.frameHash || '').toLowerCase() === leg.stateHash.toLowerCase(),
    );
  });
};

const takeAckLegOutput = (
  outputs: RoutedEntityInput[],
  leg: CrossJAckLeg,
): RoutedEntityInput | undefined => {
  const carriers = outputs.flatMap((output, index) => {
    const txIndex = findMatchingAckTxIndex(output, leg);
    if (txIndex === -1) return [];
    const tx = output.entityTxs?.[txIndex];
    return [{ output, index, txIndex, accountInput: tx?.type === 'accountInput' ? tx.data : undefined }];
  });
  const [first, ...copies] = carriers;
  if (!first || copies.length === 0) return first?.output;
  const signedAck = first.accountInput && accountInputAck(first.accountInput);
  if (!signedAck || !copies.every(({ accountInput }) =>
    accountInput && canonicalConsensusValuesEqual(accountInputAck(accountInput), signedAck))) return undefined;
  for (const { output, index, txIndex, accountInput } of copies.reverse()) {
    const txs = [...(output.entityTxs ?? [])];
    if (accountInput?.kind === 'ack_frame') {
      const { ack: _queuedInPair, ...successorProposal } = accountInput;
      txs[txIndex] = { type: 'accountInput', data: successorProposal };
      outputs[index] = { ...output, entityTxs: txs };
      continue;
    }
    txs.splice(txIndex, 1);
    if (txs.length === 0) outputs.splice(index, 1);
    else outputs[index] = { ...output, entityTxs: txs };
  }
  return first.output;
};

export const markCommittedAtomicCrossJAckOutputs = (
  outputs: RoutedEntityInput[],
  pairs: CrossJPairs,
): void => {
  for (const pair of pairs) {
    if (pair.phase !== 'proposal') continue;
    const sourceOutput = takeAckLegOutput(outputs, pair.sourceAccountFrame);
    const targetOutput = takeAckLegOutput(outputs, pair.targetAccountFrame);
    if (!sourceOutput || !targetOutput || sourceOutput === targetOutput) {
      throw new Error(`RUNTIME_CROSS_J_ATOMIC_ACK_OUTPUTS_INVALID:${pair.pairKey}`);
    }
    for (const output of [sourceOutput, targetOutput]) {
      output.atomicCrossJurisdictionPair = { phase: 'ack', pairKey: pair.pairKey };
    }
  }
};

export const summarizeAtomicCrossJAccountInput = (
  input: RoutedEntityInput,
  inputIndex: number,
) => ({
  inputIndex,
  entityId: input.entityId,
  signerId: input.signerId,
  fromRuntimeId: input.from ?? '',
  sourceRuntimeFrame: input.sourceRuntimeFrame ?? null,
  accountInputs: getEffectiveEntityInputTxs(input).flatMap(tx => {
    if (tx.type !== 'accountInput') return [];
    const ack = accountInputAck(tx.data);
    const proposal = accountInputProposal(tx.data);
    const crossPulls =
      proposal?.frame.accountTxs.flatMap(accountTx => {
        if (accountTx.type !== 'cross_pull_lock') return [];
        const route = accountTx.data.route as { orderId?: unknown; routeHash?: unknown } | undefined;
        return [{
          leg: accountTx.data.leg,
          orderId: typeof route?.orderId === 'string' ? route.orderId : '',
          routeHash: typeof route?.routeHash === 'string' ? route.routeHash : '',
        }];
      }) ?? [];
    const crossCloses =
      proposal?.frame.accountTxs.flatMap(accountTx => {
        if (accountTx.type !== 'cross_pull_close') return [];
        const binding = accountTx.data.crossJurisdiction as { leg?: unknown; orderId?: unknown; routeHash?: unknown } | undefined;
        const binary = typeof accountTx.data.binary === 'string' ? accountTx.data.binary : '';
        return [{
          leg: typeof binding?.leg === 'string' ? binding.leg : '',
          orderId: typeof binding?.orderId === 'string' ? binding.orderId : '',
          routeHash: typeof binding?.routeHash === 'string' ? binding.routeHash : '',
          pullId: typeof accountTx.data.pullId === 'string' ? accountTx.data.pullId : '',
          binaryHash: binary ? keccak256(toUtf8Bytes(binary)).toLowerCase() : null,
          executionAmount: accountTx.data.executionAmount !== undefined ? accountTx.data.executionAmount.toString() : null,
        }];
      }) ?? [];
    return [{
      kind: tx.data.kind,
      fromEntityId: tx.data.fromEntityId,
      toEntityId: tx.data.toEntityId,
      ackHeight: ack?.height ?? null,
      ackFrameHash: typeof ack?.frameHash === 'string' && ack.frameHash ? ack.frameHash.toLowerCase() : null,
      proposalHeight: proposal?.frame.height ?? null,
      crossPulls,
      crossCloses,
    }];
  }),
});

/** Canonical bounded Entity scope for rejected cross-j admission legs (lowercased, deduped, sorted). */
export const crossJRejectedCohortEntityScope = (entityIds: readonly string[]): string => {
  const unique = [...new Set(entityIds.map(id => id.trim().toLowerCase()).filter(Boolean))].sort();
  return unique.length <= 2 ? unique.join(':') : keccak256(toUtf8Bytes(unique.join(':'))).toLowerCase();
};

export const recordRejectedAtomicCrossJInputs = (
  env: RuntimeReplica,
  code:
    | 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH'
    | 'CROSS_J_ACCOUNT_PAIR_PROTOCOL_REJECTED'
    | 'CROSS_J_ACCOUNT_PAIR_NOT_COMMITTED',
  summary: string,
  severity: 'warning' | 'critical' = 'warning',
  entityId = '',
): void => {
  // One incident per rejected admission batch prevents per-leg amplification
  // into thousands of durable records and log lines. Scoping by the sorted
  // receiving Entity IDs separates distinct local target sets without claiming
  // per-sender-peer isolation (bounded at MAX_RUNTIME_SECURITY_INCIDENTS).
  recordRuntimeSecurityIncident(env, {
    domain: 'cross-j',
    code,
    source: 'remote-ingress',
    severity,
    summary,
    entityId,
  });
};
