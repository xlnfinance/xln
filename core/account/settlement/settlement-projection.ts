/**
 * Pure post-settlement Delta projection.
 *
 * Solidity settlement changes only collateral/ondelta rows. Building another
 * Account candidate here would nest transitions and duplicate ownership. The
 * proof builder already walks every Delta to create its flat contract array,
 * so it receives only these O(changed-token) replacements.
 */
import type { AccountReplica, DebtForgiveness, Delta, SettlementDiff } from '../../types/account';
import { getDefaultCreditLimit } from '../utils';
import { INT512_MAX, INT512_MIN, UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { assertSettlementTokenId, compileOps } from '../../protocol/settlement/operations';
import { assertAccountDeltaCapacity, createDefaultDelta } from '../state/delta';

/** Hold only each side's decrease in collateral. Reserve transfers consume no Account capacity. */
export const settlementHoldForDiff = ({ tokenId, ondeltaDiff, collateralDiff }: SettlementDiff) => ({
  tokenId,
  left: ondeltaDiff < 0n ? -ondeltaDiff : 0n,
  right: collateralDiff < ondeltaDiff ? ondeltaDiff - collateralDiff : 0n,
});

export const createSettlementDeltaValue = (account: AccountReplica, tokenId: number): Delta => {
  assertSettlementTokenId(tokenId, 'delta');
  const existing = account.state.deltas.get(tokenId);
  if (existing) return { ...existing };
  const created = createDefaultDelta(tokenId);
  const creditLimit = getDefaultCreditLimit(tokenId);
  created.leftCreditLimit = creditLimit;
  created.rightCreditLimit = creditLimit;
  return created;
};

export const projectSettlementDeltaOverrides = (
  account: AccountReplica,
  diffs: readonly SettlementDiff[],
  forgiveDebts: readonly DebtForgiveness[],
): ReadonlyMap<number, Delta> => {
  const projected = new Map<number, Delta>();
  const workspace = account.state.settlementWorkspace;
  const workspaceHolds = new Map<number, { left: bigint; right: bigint }>();
  if (workspace && workspace.status !== 'submitted') {
    for (const diff of compileOps(workspace.ops, workspace.lastModifiedByLeft).diffs) {
      const { left, right } = settlementHoldForDiff(diff);
      if (left === 0n && right === 0n) continue;
      const existing = workspaceHolds.get(diff.tokenId);
      workspaceHolds.set(diff.tokenId, {
        left: (existing?.left ?? 0n) + left,
        right: (existing?.right ?? 0n) + right,
      });
    }
  }
  const getProjected = (tokenId: number): Delta => {
    const current = projected.get(tokenId);
    if (current) return current;
    if (!account.state.deltas.has(tokenId)) {
      const projectedNewRows = [...projected.keys()]
        .filter(projectedTokenId => !account.state.deltas.has(projectedTokenId)).length;
      assertAccountDeltaCapacity(account.state.deltas.size + projectedNewRows + 1, 'insert');
    }
    const created = createSettlementDeltaValue(account, tokenId);
    const held = workspaceHolds.get(tokenId);
    if (held) {
      created.leftHold = created.leftHold > held.left ? created.leftHold - held.left : 0n;
      created.rightHold = created.rightHold > held.right ? created.rightHold - held.right : 0n;
    }
    projected.set(tokenId, created);
    return created;
  };
  for (const diff of diffs) {
    const delta = getProjected(diff.tokenId);
    const collateral = delta.collateral + diff.collateralDiff;
    const ondelta = delta.ondelta + diff.ondeltaDiff;
    if (collateral < 0n || collateral > UINT256_MAX) {
      throw new Error(`SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=${diff.tokenId}`);
    }
    if (ondelta < INT512_MIN || ondelta > INT512_MAX) {
      throw new Error(`SETTLEMENT_PROJECTED_ONDELTA_RANGE:token=${diff.tokenId}`);
    }
    delta.collateral = collateral;
    delta.ondelta = ondelta;
  }
  for (const forgive of forgiveDebts) getProjected(forgive.tokenId);
  for (const tokenId of workspaceHolds.keys()) {
    if (account.state.deltas.has(tokenId)) getProjected(tokenId);
  }
  return projected;
};
