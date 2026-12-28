import type { StackContractName } from '../../core/jurisdiction/adapter/stack-manager/types';

// The local devnet starts at nonce zero. Keep the order from rpc-contract-stack.ts.
export const creationOrder = [
  'account',
  'hankoVerifier',
  'entityRegistryOps',
  'entityRegistry',
  'clauseEvaluator',
  'depositoryOps',
  'hashLadderRegistry',
  'depository',
] as const satisfies readonly StackContractName[];

// One bindShareDepository call follows the last CREATE.
export const POST_DEPLOY_NONCE = creationOrder.length + 1;
