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
const auditDocPath = 'docs/security/contract-governance-scan.md';

const depository = readText(depositoryPath);
const depositoryOps = readText(depositoryOpsPath);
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
] as const) {
  for (const forbidden of ['tx.origin', 'selfdestruct', 'onlyOwner', 'Ownable']) {
    assertNotIncludes(source, forbidden, path);
  }
}

assertFunctionAllowlist(depository, depositoryPath, [
  'adminRegisterExternalToken',
  'computeWatchtowerCounterDisputeHash',
  'enforceDebts',
  'getHashLadderReveal',
  'getTokensLength',
  'isGovShareToken',
  'mintToReserve',
  'onERC1155Received',
  'processBatch',
  'registerExternalToken',
  'registerSourceHashLadderReveal',
  'registerTargetHashLadderReveal',
  'reserveBalanceAt',
  'revealSecret',
  'watchtowerCounterDispute',
  'watchtowerStartDispute',
]);

assertFunctionAllowlist(clauseEvaluator, clauseEvaluatorPath, [
  'applyBatch',
  'maxRevealDeadline',
  'validateArgumentsStrict',
  'decodeTransformerArgumentListStrict',
  'encodeBatch',
]);

assertFunctionAllowlist(entityRegistry, entityRegistryPath, [
  'activateBoard',
  'bindShareDepository',
  'cancelBoardProposal',
  'commitBoard',
  'depositoryControlBalanceAt',
  'dividendBalanceAt',
  'foundationAddShareDepository',
  'foundationRegisterExternalToken',
  'shareDepositories',
  'shareDepository',
  'computeWatchtowerMinSequenceHankoHash',
  'computeWatchtowerPairMinSequenceHankoHash',
  'setWatchtowerMinSequence',
  'setWatchtowerPairMinSequence',
  'retiredBoardValidUntil',
  'cancelEntityRegistryAction',
  'computeBoardProposalCancelHash',
  'computeBoardProposalHash',
  'computeFoundationActionHash',
  'entityTransferTokens',
  'encodeEntityTransferHankoPayload',
  'encodeBoardProposalCancelHankoPayload',
  'encodeBoardProposalHankoPayload',
  'computeEntityTransferHankoHash',
  'encodeCancelEntityRegistryActionHankoPayload',
  'computeCancelEntityRegistryActionHankoHash',
  'encodeReleaseControlSharesHankoPayload',
  'computeReleaseControlSharesHankoHash',
  'extendFoundationDelay',
  'foundationRegisterEntity',
  'getEntityInfo',
  'getTokenIds',
  'hasExternalCirculatingControl',
  'proposeBoard',
  'registerNumberedEntitiesBatch',
  'registerNumberedEntity',
  'registerNumberedEntityWithDelay',
  'releaseControlShares',
  'releaseControlSharesByControl',
  'syncControlReserveToken',
  'verifyHankoSignature',
  'verifyCurrentHankoSignature',
  'verifyHankoWithExpiry',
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
assertFunctionHeaderIncludes(depository, depositoryPath, 'registerSourceHashLadderReveal', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'registerTargetHashLadderReveal', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'revealSecret', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'watchtowerCounterDispute', 'external nonReentrant');
assertFunctionHeaderIncludes(depository, depositoryPath, 'watchtowerStartDispute', 'external nonReentrant');
const targetReveal = getFunctionBody(depository, 'registerTargetHashLadderReveal', depositoryPath);
assertIncludes(targetReveal, '_registerHashLadderReveal(beneficiary, registration, hankoData, true);', `${depositoryPath}:registerTargetHashLadderReveal`);
const sourceReveal = getFunctionBody(depository, 'registerSourceHashLadderReveal', depositoryPath);
assertIncludes(sourceReveal, '_registerHashLadderReveal(sourceHub, registration, hankoData, false);', `${depositoryPath}:registerSourceHashLadderReveal`);
const sharedReveal = getFunctionBody(depository, '_registerHashLadderReveal', depositoryPath);
assertIncludes(sharedReveal, 'DepositoryOps.verifyHashLadderReveal(entityId, registration, hankoData, entityRegistry, expectTargetRole);', `${depositoryPath}:_registerHashLadderReveal`);
const verifyReveal = getFunctionBody(depositoryOps, 'verifyHashLadderReveal', depositoryOpsPath);
assertIncludes(verifyReveal, 'if (registration.targetRole != expectTargetRole) revert E1();', `${depositoryOpsPath}:verifyHashLadderReveal`);
assertIncludes(
  verifyReveal,
  'keccak256(abi.encode(domain, block.chainid, address(this), entityId, registration))',
  `${depositoryOpsPath}:verifyHashLadderReveal`,
);
assertIncludes(
  verifyReveal,
  'IEntityRegistry(entityRegistry).verifyCurrentHankoSignature(hankoData, digest);',
  `${depositoryOpsPath}:verifyHashLadderReveal`,
);
assertIncludes(
  verifyReveal,
  'if (!valid || entityId == bytes32(0) || signerEntity != entityId) revert E4();',
  `${depositoryOpsPath}:verifyHashLadderReveal`,
);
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
assertIncludes(towerWindow, 'if (block.timestamp < end - (authorized < shared ? authorized : shared)) revert E2();', accountPath);
for (const rule of [
  'uint256 duration = account.disputeTimeout - account.disputeStartTimestamp;',
  'if (lastResortWindowSeconds == 0 || lastResortWindowSeconds > duration) revert E2();',
  '_requireWatchtowerWindow(account.disputeTimeout, duration, lastResortWindowSeconds);',
  '_requireWatchtowerWindow(starterFloor, _nonStarterResponseSeconds(account), lastResortWindowSeconds);',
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
const watchtowerStartEntry = getFunctionBody(depository, 'watchtowerStartDispute', depositoryPath);
assertIncludes(watchtowerStartEntry, 'DepositoryOps.verifyWatchtowerStartDispute(', `${depositoryPath}:watchtowerStartDispute`);
assertIncludes(watchtowerStartEntry, 'Court.startDisputeEncoded(', `${depositoryPath}:watchtowerStartDispute`);

// Historical board authority exists only for bilateral dispute evidence. Every
// direct money/governance action must keep using the current-board verifier.
assertOccurrenceCount(account, '.verifyHankoSignature(', 2, accountPath);
for (const name of ['verifyDisputeProofHanko', '_disputeStart'] as const) {
  assertIncludes(getFunctionBody(account, name, accountPath), '.verifyHankoSignature(', `${accountPath}:${name}`);
}

assertNotIncludes(entityRegistry, 'onlyFoundation', entityRegistryPath);
assertIncludes(entityRegistry, '_verifyCurrentHankoSignature(hankoData, actionHash)', entityRegistryPath);
assertIncludes(entityRegistry, 'entityActionNonces[foundationId] = actionNonce;', entityRegistryPath);
for (const name of [
  'foundationRegisterEntity',
  'foundationRegisterExternalToken',
  'foundationAddShareDepository',
] as const) {
  assertIncludes(
    getFunctionBody(entityRegistry, name, entityRegistryPath),
    '_authorizeFoundation(',
    `${entityRegistryPath}:${name}`,
  );
}
for (const [name, requiredText] of [
  ['proposeBoard', '_requireBoardAuthority(entityId, proposerType, proposalHash, authorizations, snapshotTs);'],
  ['cancelBoardProposal', '_requireBoardAuthority(entityId, proposerType, cancelHash, authorizations, snapshotTs);'],
  ['_requireCurrentEntityHanko', '(bytes32 recoveredEntityId, bool valid) = _verifyCurrentHankoSignature(hankoData, digest);'],
  ['_requireCurrentEntityHanko', 'require(valid && recoveredEntityId == entityId, "Invalid entity signature");'],
  ['entityTransferTokens', '_requireCurrentEntityHanko(entityId, hankoData, transferHash);'],
  ['releaseControlShares', '_requireCurrentEntityHanko(entityId, hankoData, releaseHash);'],
  ['setWatchtowerMinSequence', '_requireCurrentEntityHanko(entityId, hankoData, actionHash);'],
  ['setWatchtowerPairMinSequence', '_requireCurrentEntityHanko(entityId, hankoData, actionHash);'],
  ['releaseControlSharesByControl', '_requireReserveControlMajority(entityId, digest, controlHankos, uint48(block.timestamp - 1));'],
  ['extendFoundationDelay', '_requireReserveControlMajority(entityId, digest, controlHankos, uint48(block.timestamp - 1));'],
  ['cancelEntityRegistryAction', '_requireCurrentEntityHanko(entityId, hankoData, cancelHash);'],
] as const) {
  assertIncludes(getFunctionBody(entityRegistry, name, entityRegistryPath), requiredText, `${entityRegistryPath}:${name}`);
}
assertIncludes(
  getFunctionBody(entityRegistry, 'activateBoard', entityRegistryPath),
  'require(block.timestamp >= entity.activateAt, "Delay period not met");',
  `${entityRegistryPath}:activateBoard`,
);
// Both entry points share _verify. A rejected envelope must also clear
// historical-board evidence so it cannot be used for a tower appointment.
const verifyBody = getFunctionBody(hankoVerifier, '_verify', hankoVerifierPath);
for (const guard of ['hanko.claims.length == 0', '!membersOk', 'signatureCount == 0 && memberCount == 0']) {
  assertIncludes(verifyBody, `if (${guard}) return (bytes32(0), false, bytes32(0), 0);`, hankoVerifierPath);
}
assertIncludes(
  getFunctionBody(hankoVerifier, 'verifyWithExpiry', hankoVerifierPath),
  'return _verify(entities, hankoData, hash, false);',
  hankoVerifierPath,
);
assertIncludes(
  getFunctionBody(hankoVerifier, 'verify', hankoVerifierPath),
  '(entityId, success,,) = _verify(entities, hankoData, hash, currentOnly);',
  hankoVerifierPath,
);
assertIncludes(hankoVerifier, 'if (signer == address(0)) return new address[](0);', hankoVerifierPath);
assertIncludes(hankoVerifier, 'if (nestedIndex >= claimIndex) revert InvalidHankoClaimOrder();', hankoVerifierPath);
assertIncludes(hankoVerifier, 'revert DuplicateHankoClaimEntity();', hankoVerifierPath);
assertNotIncludes(entityRegistry, 'eoaVotingPower', entityRegistryPath);
assertIncludes(entityRegistry, 'entityActionNonces[entityId] = actionNonce;', entityRegistryPath);
assertIncludes(entityRegistry, 'event EntityRegistryActionExecuted(', entityRegistryPath);
assertIncludes(entityRegistry, 'event EntityRegistryActionCancelled(', entityRegistryPath);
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
