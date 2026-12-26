#!/usr/bin/env bun

import { readFileSync } from 'node:fs';
import { checkOnchainHankoAst } from './check-onchain-hanko-ast.ts';

const readText = (path: string): string => readFileSync(path, 'utf8');

const assertIncludes = (text: string, needle: string, path: string): void => {
  if (!text.includes(needle)) throw new Error(`${path} is missing required text: ${needle}`);
};

const assertNotIncludes = (text: string, needle: string, path: string): void => {
  if (text.includes(needle)) throw new Error(`${path} contains forbidden text: ${needle}`);
};

const assertOccurrenceCount = (text: string, needle: string, expected: number, path: string): void => {
  const actual = text.split(needle).length - 1;
  if (actual !== expected) throw new Error(`${path} expected ${expected} occurrences of ${needle}, got ${actual}`);
};

const getFunctionHeader = (source: string, name: string, path: string): string => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^\\s*function\\s+${escaped}\\s*\\([\\s\\S]*?\\)\\s*([^\\{;]*)[\\{;]`, 'm')
    .exec(source);
  if (!match) throw new Error(`${path} missing function ${name}`);
  return match[0].replace(/\s+/g, ' ').trim();
};

const assertFunctionHeaderIncludes = (source: string, path: string, name: string, needle: string): void => {
  const header = getFunctionHeader(source, name, path);
  if (!header.includes(needle)) {
    throw new Error(`${path} ${name} header missing ${needle}: ${header}`);
  }
};

const getFunctionBody = (source: string, name: string, path: string): string => {
  const header = getFunctionHeader(source, name, path);
  const headerStart = source.indexOf(header.replace(/ /g, ''));
  const nameOffset = source.indexOf(`function ${name}`);
  const bodyStart = source.indexOf('{', Math.max(0, nameOffset, headerStart));
  if (bodyStart < 0) throw new Error(`${path} ${name} body missing`);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(bodyStart, index + 1);
  }
  throw new Error(`${path} ${name} body is unterminated`);
};

const externalOrPublicFunctions = (source: string): string[] => {
  const functions: string[] = [];
  const pattern = /^\s*function\s+([A-Za-z0-9_]+)\s*\([\s\S]*?\)\s*([^{;]*)[{;]/gm;
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    if (!name) continue;
    const suffix = match[2] ?? '';
    if (/\b(external|public)\b/.test(suffix)) functions.push(name);
  }
  return Array.from(new Set(functions)).sort();
};

const stripInterfaceBlocks = (source: string): string =>
  source.replace(/^\s*interface\s+[A-Za-z0-9_]+\s*\{[\s\S]*?^\}/gm, '');

const assertFunctionAllowlist = (source: string, path: string, allowed: string[]): void => {
  const actual = externalOrPublicFunctions(stripInterfaceBlocks(source));
  const expected = [...allowed].sort();
  const unexpected = actual.filter((name) => !expected.includes(name));
  const missing = expected.filter((name) => !actual.includes(name));
  if (unexpected.length || missing.length) {
    throw new Error(
      `${path} external/public surface drift: unexpected=${unexpected.join(',') || '-'} missing=${missing.join(',') || '-'}`,
    );
  }
};

const depositoryPath = 'jurisdictions/solidity/Depository.sol';
const entityRegistryPath = 'jurisdictions/solidity/EntityRegistry.sol';
const hankoVerifierPath = 'jurisdictions/solidity/HankoVerifier.sol';
const accountPath = 'jurisdictions/solidity/Court.sol';
const clauseEvaluatorPath = 'jurisdictions/solidity/ClauseEvaluator.sol';
const depositoryOpsPath = 'jurisdictions/solidity/DepositoryOps.sol';
const hashLadderRegistryPath = 'jurisdictions/solidity/HashLadderRegistry.sol';
const auditDocPath = 'docs/security/contract-governance-scan.md';

const depository = readText(depositoryPath);
const depositoryOps = readText(depositoryOpsPath);
const hashLadderRegistry = readText(hashLadderRegistryPath);
const entityRegistry = readText(entityRegistryPath);
const hankoVerifier = readText(hankoVerifierPath);
const account = readText(accountPath);
const clauseEvaluator = readText(clauseEvaluatorPath);
const auditDoc = readText(auditDocPath);

for (const [path, source] of [
  [depositoryPath, depository],
  [entityRegistryPath, entityRegistry],
  [hankoVerifierPath, hankoVerifier],
  [accountPath, account],
  [clauseEvaluatorPath, clauseEvaluator],
  [depositoryOpsPath, depositoryOps],
  [hashLadderRegistryPath, hashLadderRegistry],
] as const) {
  for (const forbidden of ['tx.origin', 'selfdestruct', 'onlyOwner', 'Ownable']) {
    assertNotIncludes(source, forbidden, path);
  }
}

assertFunctionAllowlist(depository, depositoryPath, [
  'adminRegisterExternalToken',
  'blockFloorMs',
  'collateralBalanceAt',
  'computeWatchtowerCounterDisputeHash',
  'enforceDebts',
  'getTokensLength',
  'hashLadderRevealBlock',
  'hashLadderReveals',
  'isGovShareToken',
  'mintToReserve',
  'onERC1155Received',
  'processBatch',
  'registerExternalToken',
  'registerHashLadderReveal',
  'reserveBalanceAt',
  'revealSecret',
  'setBatchFee',
  'watchtowerCounterDispute',
]);

assertFunctionAllowlist(clauseEvaluator, clauseEvaluatorPath, [
  'applyBatch',
  'maxRevealDeadline',
  'decodeTransformerArgumentListStrict',
  'encodeBatch',
]);

assertFunctionAllowlist(entityRegistry, entityRegistryPath, [
  'activateBoard',
  'bindShareDepository',
  'cancelBoardProposal',
  'cancelBoardProposalWithCollateral',
  'cancelControlShareRelease',
  'cancelControlShareReleaseWithCollateral',
  'depositoryControlBalanceAt',
  'dividendBalanceAt',
  'executeControlShareRelease',
  'foundationAddShareDepository',
  'foundationQueueBatchFee',
  'foundationRegisterExternalToken',
  'shareDepositories',
  'shareDepository',
  'computeWatchtowerMinSequenceHankoHash',
  'computeWatchtowerPairMinSequenceHankoHash',
  'setWatchtowerMinSequence',
  'setWatchtowerPairMinSequence',
  'cancelEntityRegistryAction',
  'computeBoardProposalCancelHash',
  'computeBoardProposalHash',
  'computeFoundationActionHash',
  'entityTransferTokens',
  'computeEntityTransferHankoHash',
  'computeCancelEntityRegistryActionHankoHash',
  'computeReleaseControlSharesHankoHash',
  'extendFoundationDelay',
  'extendFoundationDelayWithCollateral',
  'foundationRegisterEntity',
  'getEntityInfo',
  'getTokenIds',
  'hasExternalCirculatingControl',
  'hasExternalCirculatingDividend',
  'proposeBoard',
  'proposeBoardWithCollateral',
  'registerNumberedEntitiesBatch',
  'registerNumberedEntity',
  'registerNumberedEntityWithDelay',
  'releaseControlShares',
  'releaseControlSharesByControl',
  'releaseControlSharesByControlWithCollateral',
  'syncControlReserveToken',
  'verifyCounterDisputeHanko',
  'verifyHankoSignature',
  'verifyCurrentHankoSignature',
]);
// Removed dead surface (zero production callers): resolveEntityId,
// getGovernanceInfo, getEntityFromToken. Do not reintroduce without callers.

// Deployment authority is deliberately not a public protocol surface. It is
// used only by chain-gated local-dev helpers and must remain immutable.
assertIncludes(depository, 'address private immutable admin;', depositoryPath);
assertIncludes(depository, 'uint256 private constant LOCAL_DEV_CHAIN_ID = 31337;', depositoryPath);
assertIncludes(depository, 'uint256 private constant SECONDARY_LOCAL_DEV_CHAIN_ID = 31338;', depositoryPath);
assertIncludes(depository, 'msg.sender != admin', depositoryPath);
assertIncludes(depository, 'block.chainid != LOCAL_DEV_CHAIN_ID', depositoryPath);
assertIncludes(depository, 'block.chainid != SECONDARY_LOCAL_DEV_CHAIN_ID', depositoryPath);
assertFunctionHeaderIncludes(depository, depositoryPath, 'processBatch', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'registerHashLadderReveal', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'revealSecret', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'watchtowerCounterDispute', 'external nonReentrant');
// Anyone may write a hash-ladder reveal, so partial rises monotonically
// (witness.fillRatio > slot.partialRatio) and full (0xFFFF) tracks an independent timestamp/block.
assertIncludes(depository, 'mapping (bytes32 => HashLadderSlot) private _hashLadderSlots;', depositoryPath);
const reveal = getFunctionBody(hashLadderRegistry, 'registerReveal', hashLadderRegistryPath);
for (const rule of [
  'if (slot.fullRaisedAt != 0) return;',
  'if (witness.fillRatio <= slot.partialRatio || slot.fullRaisedAt != 0) return;',
]) assertOccurrenceCount(reveal, rule, 1, `${hashLadderRegistryPath}:registerReveal`);
assertFunctionHeaderIncludes(depository, depositoryPath, 'mintToReserve', 'external onlyLocalDevAdmin');
assertFunctionHeaderIncludes(depository, depositoryPath, 'adminRegisterExternalToken', 'external onlyLocalDevAdmin nonReentrant');
const tokenRegistration = getFunctionBody(depository, 'registerExternalToken', depositoryPath);
// Listing authority is the EntityRegistry (Foundation Hanko), never a key.
assertIncludes(
  tokenRegistration,
  'if (msg.sender != entityRegistry) revert E2();',
  `${depositoryPath}:registerExternalToken`,
);
assertNotIncludes(tokenRegistration, 'admin', `${depositoryPath}:registerExternalToken`);
assertFunctionHeaderIncludes(depository, depositoryPath, 'enforceDebts', 'external nonReentrant');
const erc1155Receiver = getFunctionBody(depository, 'onERC1155Received', depositoryPath);
assertIncludes(erc1155Receiver, 'msg.sender != entityRegistry', `${depositoryPath}:onERC1155Received`);
assertIncludes(
  erc1155Receiver,
  'from != entityTreasury(entityNumber)',
  `${depositoryPath}:onERC1155Received`,
);
// ClauseEvaluator must stay 100% stateless: all published facts live in Depository.
assertNotIncludes(clauseEvaluator, 'mapping(', clauseEvaluatorPath);
assertNotIncludes(clauseEvaluator, 'revealSecret(', clauseEvaluatorPath);
assertIncludes(depository, 'mapping (bytes32 => uint256) public secretReveals;', depositoryPath);
assertIncludes(depository, 'DepositoryOps.computeBatchHankoHash(DOMAIN_SEPARATOR, entityId, encodedBatch, nonce)', depositoryPath);
assertIncludes(depository, 'if (nonce != entityNonces[entityId] + 1) revert E2();', depositoryPath);
assertIncludes(depository, 'entityNonces[entityId] = nonce;', depositoryPath);
const watchtowerRegistration = getFunctionBody(account, 'registerWatchtowerCounterDispute', accountPath);
assertIncludes(
  watchtowerRegistration,
  'if (account.disputeHash == bytes32(0)) revert IDepositoryDelegateErrorAbi.E5();',
  `${accountPath}:registerWatchtowerCounterDispute`,
);
assertIncludes(
  watchtowerRegistration,
  'if (params.cooperative || params.sig.length == 0) revert E2();',
  `${accountPath}:registerWatchtowerCounterDispute`,
);
const towerWindow = getFunctionBody(account, '_requireWatchtowerWindow', accountPath);
assertIncludes(towerWindow, 'uint256 shared = duration / 2;', accountPath);
assertIncludes(towerWindow, 'if (!_clockReached(startTs, startBlock, end - (authorized < shared ? authorized : shared))) revert E2();', accountPath);
for (const rule of [
  'uint256 duration = account.disputeTimeout - startTs;',
  'if (lastResortWindowSeconds == 0 || lastResortWindowSeconds > duration) revert E2();',
  '_requireWatchtowerWindow(startTs, startBlock, account.disputeTimeout, duration, lastResortWindowSeconds);',
]) {
  assertIncludes(watchtowerRegistration, rule, accountPath);
}
const watchtowerEntry = getFunctionBody(depository, 'watchtowerCounterDispute', depositoryPath);
assertIncludes(watchtowerEntry, 'Court.registerWatchtowerCounterDispute(', `${depositoryPath}:watchtowerCounterDispute`);
assertIncludes(watchtowerEntry, 'msg.sender,', `${depositoryPath}:watchtowerCounterDispute`);
assertIncludes(watchtowerEntry, 'entityId,', `${depositoryPath}:watchtowerCounterDispute`);
assertIncludes(
  watchtowerRegistration,
  'if (!valid || recoveredEntity != entityId) revert E4();',
  `${accountPath}:registerWatchtowerCounterDispute`,
);
// A tower answers disputes and never starts one: who starts a dispute chooses its state.
assertNotIncludes(depository, 'watchtowerStartDispute', depositoryPath);

// Historical board authority exists only for bilateral dispute evidence. Every
// direct money/governance action must keep using the current-board verifier.
assertOccurrenceCount(account, '.verifyHankoSignature(', 2, accountPath);
assertOccurrenceCount(account, '.verifyCounterDisputeHanko(', 1, accountPath);
for (const name of ['_verifyDisputeProofHanko', '_disputeStart'] as const) {
  assertIncludes(getFunctionBody(account, name, accountPath), '.verifyHankoSignature(', `${accountPath}:${name}`);
}
assertIncludes(
  getFunctionBody(account, '_verifyDisputeProofHanko', accountPath),
  '.verifyCounterDisputeHanko(',
  `${accountPath}:_verifyDisputeProofHanko`,
);

assertNotIncludes(entityRegistry, 'onlyFoundation', entityRegistryPath);
assertIncludes(entityRegistry, '_verifyCurrentHankoSignature(hankoData, actionHash)', entityRegistryPath);
assertIncludes(entityRegistry, 'entityActionNonces[foundationId] = actionNonce;', entityRegistryPath);
for (const name of [
  'foundationRegisterEntity',
  'foundationRegisterExternalToken',
  'foundationAddShareDepository',
  'foundationQueueBatchFee',
] as const) {
  assertIncludes(
    getFunctionBody(entityRegistry, name, entityRegistryPath),
    '_authorizeFoundation(',
    `${entityRegistryPath}:${name}`,
  );
}
for (const [name, requiredText] of [
  ['_proposeBoard', '_requireBoardAuthority(entityId, proposerType, proposalHash, authorizations, hubAttestations, snapshotTs);'],
  ['_cancelBoardProposal', '_requireBoardAuthority(entityId, proposerType, cancelHash, authorizations, hubAttestations, snapshotTs);'],
  ['_requireCurrentEntityHanko', '(bytes32 recoveredEntityId, bool valid) = _verifyCurrentHankoSignature(hankoData, digest);'],
  ['_requireCurrentEntityHanko', 'require(valid && recoveredEntityId == entityId, "Invalid entity signature");'],
  ['entityTransferTokens', '_requireCurrentEntityHanko(entityId, hankoData, transferHash);'],
  ['releaseControlShares', '_requireCurrentEntityHanko(entityId, hankoData, releaseHash);'],
  ['setWatchtowerMinSequence', '_requireCurrentEntityHanko(entityId, hankoData, actionHash);'],
  ['setWatchtowerPairMinSequence', '_requireCurrentEntityHanko(entityId, hankoData, actionHash);'],
  ['_releaseControlSharesByControl', '_requireReserveControlMajority(entityId, digest, controlHankos, hubAttestations, uint48(block.timestamp - 1));'],
  ['_extendFoundationDelay', '_requireReserveControlMajority(entityId, digest, controlHankos, hubAttestations, uint48(block.timestamp - 1));'],
  ['cancelEntityRegistryAction', '_requireCurrentEntityHanko(entityId, hankoData, cancelHash);'],
] as const) {
  assertIncludes(getFunctionBody(entityRegistry, name, entityRegistryPath), requiredText, `${entityRegistryPath}:${name}`);
}
assertIncludes(
  getFunctionBody(entityRegistry, 'activateBoard', entityRegistryPath),
  'require(block.timestamp >= entity.activateAt, "Delay period not met");',
  `${entityRegistryPath}:activateBoard`,
);
const verifyBody = getFunctionBody(hankoVerifier, '_verify', hankoVerifierPath);
for (const guard of ['hanko.claims.length == 0', '!membersOk', 'signatureCount == 0 && memberCount == 0']) {
  assertIncludes(verifyBody, `if (${guard}) return (bytes32(0), false);`, hankoVerifierPath);
}
assertIncludes(hankoVerifier, 'if (signer == address(0)) return new address[](0);', hankoVerifierPath);
assertIncludes(hankoVerifier, 'if (nestedIndex >= claimIndex) revert InvalidHankoClaimOrder();', hankoVerifierPath);
assertIncludes(hankoVerifier, 'revert DuplicateHankoClaimEntity();', hankoVerifierPath);
assertNotIncludes(entityRegistry, 'eoaVotingPower', entityRegistryPath);
assertIncludes(entityRegistry, 'entityActionNonces[entityId] = actionNonce;', entityRegistryPath);
const entityRegistryOps = readText('jurisdictions/solidity/EntityRegistryOps.sol');
assertIncludes(entityRegistryOps, 'event EntityRegistryActionExecuted(', 'jurisdictions/solidity/EntityRegistryOps.sol');
assertIncludes(entityRegistryOps, 'event EntityRegistryActionCancelled(', 'jurisdictions/solidity/EntityRegistryOps.sol');
assertIncludes(entityRegistry, 'EntityRegistryActionKind.ENTITY_TRANSFER', entityRegistryPath);
assertIncludes(entityRegistry, 'EntityRegistryActionKind.RELEASE_CONTROL_SHARES', entityRegistryPath);
assertNotIncludes(entityRegistry, 'boardHashToEntityId', entityRegistryPath);
assertNotIncludes(entityRegistry, 'Board hash already registered', entityRegistryPath);
assertNotIncludes(entityRegistry, 'function recoverEntity(', entityRegistryPath);

for (const marker of [
  '# Contract Governance And Access-Control Scan',
  '## Manual review for authorized reviewers',
  'test/dispute/DisputeEntitlementParity.test.ts',
  'test/governance/BoardRotationGrace.test.ts',
  'test/governance/HankoMembers.test.ts',
  'bun run security:contract-governance',
  'Depository production write path is `processBatch()`',
  'Local-dev helpers are chain-gated',
  'Foundation listings require a replay-protected Hanko',
  'No `tx.origin`, `selfdestruct`, `Ownable`, or `onlyOwner` usage',
]) {
  assertIncludes(auditDoc, marker, auditDocPath);
}

checkOnchainHankoAst();
console.log('contract governance scan check passed');
