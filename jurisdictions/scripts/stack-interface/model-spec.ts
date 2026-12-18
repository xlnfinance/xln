/**
 * What the builder may vary in a Depository.processBatch transaction, and the contract
 * limits that bound each input. Coefficients are measured, never written here: the keys
 * below are the ones jurisdictions/test/foundry/gas/StackGasModel.t.sol logs.
 */

export type ModelParam = { key: string; label: string; min: number; flag?: true };
/** sum(of) <= limits[limit] * (per ? count[per] : 1) */
export type ModelConstraint = { limit: string; of: readonly string[]; per?: string };
export type ModelGroup = { key: string; label: string; members: readonly string[] };

const RESERVE_OPS = ['r2rNew', 'r2rExisting', 'r2cEntries', 'c2r', 'settlements', 'deposits', 'withdrawals'] as const;

export const PROCESS_BATCH_MODEL = {
  logKey: 'Depository.processBatch',
  unit: 'Depository',
  functionName: 'processBatch',
  params: [
    { key: 'signers', label: 'Hanko signers', min: 1 },
    { key: 'firstBatch', label: "Entity's first batch ever", min: 0, flag: true },
    { key: 'r2rNew', label: 'Reserve to reserve: recipient holds none of the token', min: 0 },
    { key: 'r2rExisting', label: 'Reserve to reserve: recipient already holds the token', min: 0 },
    { key: 'r2cEntries', label: 'Reserve to collateral: entries', min: 0 },
    { key: 'r2cNewPairs', label: 'Reserve to collateral: accounts funded for the first time', min: 0 },
    { key: 'r2cExistingPairs', label: 'Reserve to collateral: accounts already holding the token', min: 0 },
    { key: 'c2r', label: 'Collateral to reserve withdrawals', min: 0 },
    { key: 'settlements', label: 'Settlements', min: 0 },
    { key: 'settlementNewDiffs', label: 'Settlement token diffs: first collateral in the token', min: 0 },
    { key: 'settlementExistingDiffs', label: 'Settlement token diffs: existing collateral', min: 0 },
    { key: 'deposits', label: 'External token deposits (ERC-20)', min: 0 },
    { key: 'withdrawals', label: 'External token withdrawals (ERC-20)', min: 0 },
    { key: 'secretReveals', label: 'Secret reveals', min: 0 },
    { key: 'disputeStarts', label: 'Dispute starts', min: 0 },
    { key: 'disputeStartTokens', label: 'Tokens in the started proofs, in total', min: 0 },
    { key: 'disputeFinalizations', label: 'Dispute finalizations', min: 0 },
    { key: 'disputeFinalizationTokens', label: 'Tokens in the finalized proof', min: 0 },
  ],
  oneTime: [
    { key: 'reserve', label: 'First operation that moves a reserve', members: RESERVE_OPS },
    { key: 'token', label: 'First external token transfer', members: ['deposits', 'withdrawals'] },
  ],
  constraints: [
    { limit: 'MAX_HANKO_ENTITIES', of: ['signers'] },
    {
      limit: 'MAX_BATCH_TOTAL_OPS',
      of: [
        'r2rNew', 'r2rExisting', 'r2cEntries', 'c2r', 'settlements', 'deposits', 'withdrawals',
        'secretReveals', 'disputeStarts', 'disputeFinalizations',
      ],
    },
    { limit: 'MAX_BATCH_RESERVE_TO_COLLATERAL_PAIRS_TOTAL', of: ['r2cNewPairs', 'r2cExistingPairs'] },
    { limit: 'MAX_RESERVE_TO_COLLATERAL_PAIRS', of: ['r2cNewPairs', 'r2cExistingPairs'], per: 'r2cEntries' },
    { limit: 'MAX_BATCH_SETTLEMENTS', of: ['settlements'] },
    { limit: 'MAX_SETTLEMENT_DIFFS', of: ['settlementNewDiffs', 'settlementExistingDiffs'], per: 'settlements' },
    { limit: 'MAX_BATCH_SECRET_REVEALS', of: ['secretReveals'] },
    { limit: 'MAX_BATCH_DISPUTE_STARTS', of: ['disputeStarts'] },
    { limit: 'MAX_DISPUTE_PROOF_TOKENS', of: ['disputeStartTokens'], per: 'disputeStarts' },
    { limit: 'MAX_BATCH_DISPUTE_FINALIZATIONS', of: ['disputeFinalizations'] },
    { limit: 'MAX_DISPUTE_PROOF_TOKENS', of: ['disputeFinalizationTokens'], per: 'disputeFinalizations' },
  ],
  assumptions: [
    'The Hanko is one board of externally owned signers who all sign: no nested entities, no placeholders.',
    'The sender is the left (lower id) entity of every account it touches, the side whose collateral moves also update the stored ondelta offset.',
    'Every transfer, account, secret and dispute targets a different counterparty, and every amount is one unit.',
    'External tokens are plain ERC-20 contracts; the Depository already holds the token and a withdrawal recipient does not.',
    'Settlements carry no debt forgiveness. The contract scans a settlement for duplicate tokens quadratically; the linear fit averages that.',
    'Dispute proofs carry no transformer clauses. The finalization is the timeout path on an account holding collateral in every token of the proof.',
  ],
  notModelled: [
    'counter-disputes', 'hash-ladder registrations', 'transformer clauses and their arguments',
    'debt creation, enforcement and forgiveness', 'ERC-721 and ERC-1155 tokens',
  ],
} as const satisfies {
  logKey: string; unit: string; functionName: string;
  params: readonly ModelParam[]; oneTime: readonly ModelGroup[]; constraints: readonly ModelConstraint[];
  assumptions: readonly string[]; notModelled: readonly string[];
};
