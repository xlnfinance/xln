/**
 * Shared TS/Rust vector for USD reference rows.
 *
 * The stack is the production shape after one late listing: the deployer pinned
 * USDT at token id 1, and a second contract with 18 decimals was listed at id 2,
 * the catalog slot of WETH. Both engines must commit the rows in the same
 * authority root and offer a hub rebalance policy for id 1 only.
 */
import { createHash } from 'node:crypto';

import { encodeAccountStateValue } from '../../../core/account/commitment/state-root';
import { canonicalAccountTxForFrameHash } from '../../../core/account/consensus/frame/hash';
import { computeEntityFrameAuthorityRoot } from '../../../core/entity/consensus/state-root';
import { handleSetHubConfigEntityTx } from '../../../core/entity/tx/handlers/account/lifecycle/admin';
import { createEmptyEnv } from '../../../core/runtime';
import type { UsdReferenceToken } from '../../../core/protocol/config/jurisdiction-config';
import type { JurisdictionConfig } from '../../../core/entity/types';
import type { AccountTx } from '../../../core/types/account';
import { state } from './same-j-financial';

const VALIDATOR = 'H1-Hub';
const USDT_CONTRACT = `0x${'a1'.repeat(20)}`;
const WETH_CONTRACT = `0x${'c2'.repeat(20)}`;
const BASE_JURISDICTION: JurisdictionConfig = {
  name: 'anchor-fixture',
  address: 'rpc://anchor-fixture',
  chainId: 31_337,
  depositoryAddress: `0x${'88'.repeat(20)}`,
  entityRegistryAddress: `0x${'77'.repeat(20)}`,
};
/** Rows of the late-listed stack: the token at id 2 has no row. */
const LATE_LISTED_ROWS: UsdReferenceToken[] = [{ asset: 'USDT', tokenId: 1, address: USDT_CONTRACT }];
const TWO_ROWS: UsdReferenceToken[] = [
  { asset: 'USDT', tokenId: 1, address: USDT_CONTRACT },
  { asset: 'WETH', tokenId: 2, address: WETH_CONTRACT },
];

const withRows = (usdReferenceTokens: readonly UsdReferenceToken[] | undefined): JurisdictionConfig =>
  ({ ...BASE_JURISDICTION, ...(usdReferenceTokens ? { usdReferenceTokens } : {}) });

const authorityCase = (name: string, usdReferenceTokens: readonly UsdReferenceToken[] | undefined) => ({
  name,
  ...(usdReferenceTokens ? { usdReferenceTokens } : {}),
  authorityRoot: computeEntityFrameAuthorityRoot({
    config: {
      mode: 'proposer-based',
      threshold: 1n,
      validators: [VALIDATOR],
      shares: { [VALIDATOR]: 1n },
      jurisdiction: withRows(usdReferenceTokens),
    },
    leaderState: { activeValidatorId: VALIDATOR, view: 0, changedAtHeight: 0 },
  }),
});

const digestTx = (tx: AccountTx): string =>
  `0x${createHash('sha256').update(encodeAccountStateValue(canonicalAccountTxForFrameHash(tx))).digest('hex')}`;

const executeSetHubConfig = () => {
  const hub = state();
  hub.config = { ...hub.config, jurisdiction: withRows(LATE_LISTED_ROWS) };
  const runtime = createEmptyEnv(null);
  runtime.quietRuntimeLogs = true;
  const input = { policyVersion: 4, rebalanceLiquidityFeeBps: 5n };
  const policies = (handleSetHubConfigEntityTx(runtime, hub, { type: 'setHubConfig', data: input }).accountTxs ?? [])
    .map(({ tx }) => tx);
  return {
    usdReferenceTokens: LATE_LISTED_ROWS,
    // The fixture Account holds deltas for both token ids.
    deltaTokenIds: [1, 2],
    input,
    policyTokenIds: policies.map(tx => (tx.type === 'rebalance_policy' ? tx.data.tokenId : -1)),
    accountTxDigests: policies.map(digestTx),
  };
};

export const executeUsdReferenceAnchorVector = () => ({
  version: 1,
  canonicalSource: 'core/jurisdiction/machine/config/usd-reference-rate.ts',
  authority: {
    validator: VALIDATOR,
    jurisdiction: BASE_JURISDICTION,
    cases: [
      authorityCase('absent', undefined),
      authorityCase('empty', []),
      authorityCase('lateListedStack', LATE_LISTED_ROWS),
      authorityCase('twoRows', TWO_ROWS),
      authorityCase('twoRowsReversedUpperCase', [...TWO_ROWS].reverse().map(row =>
        ({ ...row, address: `0x${row.address.slice(2).toUpperCase()}` }))),
    ],
  },
  setHubConfig: executeSetHubConfig(),
});
