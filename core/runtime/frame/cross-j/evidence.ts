import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { getEffectiveEntityInputTxs } from '../../../entity/consensus/output/envelope';
import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import type { RuntimeReplica, RoutedEntityInput } from '../../types';
import { selectMatchedCrossJAccountInputPairs } from '../../delivery/topology/entity-routing';
import { recordRuntimeSecurityIncident } from '../../observability/security-incidents';

type CrossJPairs = ReturnType<typeof selectMatchedCrossJAccountInputPairs>['pairs'];

type CrossJAckLeg = CrossJPairs[number]['sourceAccountFrame'];

const carriesAckLeg = (output: RoutedEntityInput, leg: CrossJAckLeg): boolean =>
  output.entityId.toLowerCase() === leg.counterpartyEntityId.toLowerCase() &&
  getEffectiveEntityInputTxs(output).some(tx => {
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

/**
 * INVARIANT: a Runtime frame queues each cross-j leg ACK once, in the output of
 * the Entity frame that committed the leg, and both legs leave together.
 *
 * Signer and authority: the local Entity that committed the leg signed the
 * ACK; this selects among its own outputs and reads no peer byte.
 * Nonce: the Account frame height and stateHash the ACK names.
 * Old state: the pair committed and each leg Account answered with its ACK.
 * New state, same Runtime frame: a later Entity frame of a leg Entity answers
 * with that signed ACK again, attached to its successor proposal or as the
 * cached reply to a replayed proposal. `pendingAccountInput` keeps the ACK for
 * retries; this frame already queued it ahead of the copy, to the same peer.
 *
 * Counterexample: a user queues an Account tx behind a Hub close pair, or a Hub
 * repeats its signed pair in one batch with the optional bundled ACK left out.
 * Three ACK carriers of two legs would share one source frame and the Hub
 * admits no cohort of three, so the close would never settle.
 */
const takeAckLegOutput = (
  outputs: RoutedEntityInput[],
  leg: CrossJAckLeg,
): RoutedEntityInput | undefined => {
  const carriers = outputs.flatMap((output, index) => {
    if (!carriesAckLeg(output, leg)) return [];
    const [tx, extra] = output.entityTxs ?? [];
    return [{ output, index, accountInput: !extra && tx?.type === 'accountInput' ? tx.data : undefined }];
  });
  const [first, ...copies] = carriers;
  if (!first || copies.length === 0) return first?.output;
  const signedAck = first.accountInput && accountInputAck(first.accountInput);
  if (!signedAck || !copies.every(({ accountInput }) =>
    accountInput && canonicalConsensusValuesEqual(accountInputAck(accountInput), signedAck))) return undefined;
  for (const { output, index, accountInput } of copies.reverse()) {
    if (accountInput?.kind !== 'ack_frame') {
      outputs.splice(index, 1);
      continue;
    }
    const { ack: _queuedInPair, ...successorProposal } = accountInput;
    outputs[index] = { ...output, entityTxs: [{ type: 'accountInput', data: successorProposal }] };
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
        if (accountTx.type !== 'cross_pull_lock' || !accountTx.data.crossJurisdiction) return [];
        return [{
          leg: accountTx.data.crossJurisdiction.leg,
          orderId: accountTx.data.crossJurisdiction.orderId,
          routeHash: accountTx.data.crossJurisdiction.routeHash,
        }];
      }) ?? [];
    return [{
      kind: tx.data.kind,
      fromEntityId: tx.data.fromEntityId,
      toEntityId: tx.data.toEntityId,
      ackHeight: ack?.height ?? null,
      proposalHeight: proposal?.frame.height ?? null,
      crossPulls,
    }];
  }),
});

export const recordRejectedAtomicCrossJInputs = (
  env: RuntimeReplica,
  code:
    | 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH'
    | 'CROSS_J_ACCOUNT_PAIR_PROTOCOL_REJECTED'
    | 'CROSS_J_ACCOUNT_PAIR_NOT_COMMITTED'
    | 'CROSS_J_INCOMPLETE_COHORT_DROPPED',
  summary: string,
  severity: 'warning' | 'critical' = 'warning',
): void => {
  // A malformed cohort is one incident. Per-leg incidents let one admitted
  // envelope amplify into thousands of durable records and log lines.
  recordRuntimeSecurityIncident(env, {
    domain: 'cross-j',
    code,
    source: 'remote-ingress',
    severity,
    summary,
    entityId: '',
  });
};
