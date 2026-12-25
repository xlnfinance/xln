/**
 * Foundation Hanko helpers for deployment scripts.
 *
 * After "deploy once", no deployer key holds listing power: external tokens are
 * listed through EntityRegistry.foundationRegisterExternalToken under a Hanko
 * from the Foundation entity (id bytes32(1)). At genesis the Foundation board is
 * either the 1-of-1 EOA passed as defaultRecipient or an M-of-N board supplied
 * via XLN_FOUNDATION_BOARD_JSON.
 *
 * Reference: jurisdictions/test/helpers/hanko.ts buildClaimsHanko/buildFoundationAction
 * and EntityRegistry.computeFoundationActionHash / _authorizeFoundation.
 */

const FOUNDATION_BOARD_ABI = ['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'];
const HANKO_BYTES_ABI = ['tuple(bytes32[],bytes,tuple(bytes32,uint256[],uint256[],uint256,uint32,uint32,uint32)[],bytes[])'];

const foundationEntityId = (ethers) => ethers.zeroPadValue(ethers.toBeHex(1), 32);

const foundationActionDomain = (ethers) =>
  ethers.keccak256(ethers.toUtf8Bytes('XLN_ENTITY_PROVIDER_FOUNDATION_ACTION_V1'));

const foundationRegisterTokenAction = (ethers) =>
  ethers.keccak256(ethers.toUtf8Bytes('REGISTER_EXTERNAL_TOKEN'));

/** keccak256(abi.encodePacked(domain, chainId, entityRegistry, foundationBoardEpoch, actionType, argumentsHash, actionNonce)). */
const computeFoundationActionHash = (ethers, { chainId, entityRegistryAddress, boardEpoch = 0n, actionType, argumentsHash, actionNonce }) =>
  ethers.keccak256(ethers.solidityPacked(
    ['bytes32', 'uint256', 'address', 'uint256', 'bytes32', 'bytes32', 'uint256'],
    [foundationActionDomain(ethers), BigInt(chainId), entityRegistryAddress, BigInt(boardEpoch), actionType, argumentsHash, BigInt(actionNonce)],
  ));

/** keccak256(abi.encode(depository, tokenType, contractAddress, externalTokenId)). */
const tokenListingArgumentsHash = (ethers, { depository, tokenType, contractAddress, externalTokenId }) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'uint8', 'address', 'uint256'],
    [depository, tokenType, contractAddress, BigInt(externalTokenId)],
  ));

const normalizePrivateKey = (key) => {
  const trimmed = String(key || '').trim();
  if (!trimmed) throw new Error('FOUNDATION_EMPTY_PRIVATE_KEY');
  return trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
};

const requireSafeIntInRange = (value, min, max, label) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`FOUNDATION_BOARD_${label}_INVALID:${String(value)}`);
  }
  return value;
};

const normalizeBoardMemberId = (ethers, rawId) => {
  if (typeof rawId !== 'string' || !/^0x[0-9a-fA-F]{40}$|^0x[0-9a-fA-F]{64}$/.test(rawId.trim())) {
    throw new Error(`FOUNDATION_BOARD_ENTITY_ID_INVALID:${String(rawId)}`);
  }
  const padded = ethers.zeroPadValue(rawId.trim(), 32).toLowerCase();
  if (BigInt(padded) <= 1n) {
    throw new Error(`FOUNDATION_BOARD_RESERVED_MEMBER_FORBIDDEN:${padded}`);
  }
  return padded;
};

const parseFoundationBoardSpec = (ethers, defaultRecipient, boardJson = process.env.XLN_FOUNDATION_BOARD_JSON) => {
  const raw = String(boardJson || '').trim();
  if (!raw) {
    return {
      votingThreshold: 1,
      entityIds: [normalizeBoardMemberId(ethers, ethers.getAddress(defaultRecipient))],
      votingPowers: [1],
      boardChangeDelay: 0,
      controlChangeDelay: 0,
      dividendChangeDelay: 0,
      isCustom: false,
    };
  }
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('FOUNDATION_BOARD_JSON_OBJECT_REQUIRED');
  }
  if (!Array.isArray(parsed.entityIds) || parsed.entityIds.length === 0) {
    throw new Error('FOUNDATION_BOARD_ENTITY_IDS_REQUIRED');
  }
  if (!Array.isArray(parsed.votingPowers) || parsed.votingPowers.length !== parsed.entityIds.length) {
    throw new Error('FOUNDATION_BOARD_VOTING_POWERS_MISMATCH');
  }
  const entityIds = parsed.entityIds.map((id) => normalizeBoardMemberId(ethers, id));
  if (entityIds.length > 255 || BigInt(entityIds[0]) >= 1n << 160n) {
    throw new Error('FOUNDATION_BOARD_MEMBERS_INVALID');
  }
  if (new Set(entityIds).size !== entityIds.length) {
    throw new Error('FOUNDATION_BOARD_DUPLICATE_MEMBER');
  }
  const votingPowers = parsed.votingPowers.map((power, i) => requireSafeIntInRange(power, 1, 65_535, `POWER_${i}`));
  const totalPower = votingPowers.reduce((sum, power) => sum + power, 0);
  const votingThreshold = requireSafeIntInRange(parsed.votingThreshold, 1, 65_535, 'THRESHOLD');
  if (votingThreshold > totalPower) {
    throw new Error(`FOUNDATION_BOARD_THRESHOLD_UNREACHABLE:${votingThreshold}:${totalPower}`);
  }
  return {
    votingThreshold,
    entityIds,
    votingPowers,
    boardChangeDelay: parsed.boardChangeDelay === undefined
      ? 0
      : requireSafeIntInRange(parsed.boardChangeDelay, 0, 0xffff_ffff, 'BOARD_DELAY'),
    controlChangeDelay: parsed.controlChangeDelay === undefined
      ? 0
      : requireSafeIntInRange(parsed.controlChangeDelay, 0, 0xffff_ffff, 'CONTROL_DELAY'),
    dividendChangeDelay: parsed.dividendChangeDelay === undefined
      ? 0
      : requireSafeIntInRange(parsed.dividendChangeDelay, 0, 0xffff_ffff, 'DIVIDEND_DELAY'),
    isCustom: true,
  };
};

const resolveInitialFoundationBoard = (ethers, defaultRecipient, spec = parseFoundationBoardSpec(ethers, defaultRecipient)) => {
  return ethers.AbiCoder.defaultAbiCoder().encode(FOUNDATION_BOARD_ABI, [[
    spec.votingThreshold,
    spec.entityIds,
    spec.votingPowers,
    spec.boardChangeDelay,
    spec.controlChangeDelay,
    spec.dividendChangeDelay,
  ]]);
};

const foundationBoardSigningKeys = (ethers, board, privateKeys) => {
  const keysByMemberId = new Map();
  for (const rawKey of privateKeys) {
    const pk = normalizePrivateKey(rawKey);
    const signingKey = new ethers.SigningKey(pk);
    const addr = ethers.computeAddress(signingKey.publicKey);
    const memberId = ethers.zeroPadValue(addr, 32).toLowerCase();
    if (!keysByMemberId.has(memberId)) keysByMemberId.set(memberId, signingKey);
  }

  const signedPower = board.entityIds.reduce((power, id, i) =>
    power + (keysByMemberId.has(id.toLowerCase()) ? Number(board.votingPowers[i]) : 0), 0);
  if (signedPower < Number(board.votingThreshold)) {
    throw new Error(`FOUNDATION_SIGNER_QUORUM_NOT_MET:signed=${signedPower}:threshold=${board.votingThreshold}`);
  }
  return keysByMemberId;
};

const encodeFoundationBoardHanko = (ethers, { actionHash, board, privateKeys }) => {
  const keysByMemberId = foundationBoardSigningKeys(ethers, board, privateKeys);
  const placeholders = [];
  const signatures = [];
  const placeholderIndexByMember = new Map();
  const signatureIndexByMember = new Map();

  for (let i = 0; i < board.entityIds.length; i++) {
    const memberId = String(board.entityIds[i]).toLowerCase();
    const signingKey = keysByMemberId.get(memberId);
    if (signingKey) {
      signatureIndexByMember.set(memberId, signatures.length);
      signatures.push(signingKey.sign(actionHash));
    } else {
      placeholderIndexByMember.set(memberId, placeholders.length);
      placeholders.push(memberId);
    }
  }

  const entityIndexes = board.entityIds.map((rawId) => {
    const memberId = String(rawId).toLowerCase();
    if (placeholderIndexByMember.has(memberId)) return placeholderIndexByMember.get(memberId);
    return placeholders.length + signatureIndexByMember.get(memberId);
  });

  const recoveryBits = new Uint8Array(Math.ceil(signatures.length / 8));
  for (let i = 0; i < signatures.length; i++) {
    if (signatures[i].v === 28) recoveryBits[Math.floor(i / 8)] |= 1 << (i % 8);
  }
  const packedSignatures = signatures.length === 0
    ? '0x'
    : ethers.concat([...signatures.flatMap((sig) => [sig.r, sig.s]), ethers.hexlify(recoveryBits)]);

  // Numbered Foundation authority uses the complete 4-field HankoBytes envelope
  // on both EVM and native TVM so 1-of-1 and M-of-N genesis share one encoder.
  return ethers.AbiCoder.defaultAbiCoder().encode(HANKO_BYTES_ABI, [[
    placeholders,
    packedSignatures,
    [[
      foundationEntityId(ethers),
      entityIndexes,
      board.votingPowers,
      board.votingThreshold,
      board.boardChangeDelay,
      board.controlChangeDelay,
      board.dividendChangeDelay,
    ]],
    [],
  ]]);
};

const readPresignedTokenListingHanko = (ethers, chainId, contractAddress) => {
  const raw = String(process.env.XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON || '').trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  const lowerAddr = String(contractAddress || '').trim().toLowerCase();
  const scopedKey = `${BigInt(chainId).toString()}:${lowerAddr}`;
  const entry = parsed[scopedKey] ?? parsed[lowerAddr];
  if (!entry) return null;
  const data = typeof entry === 'string' ? entry : String(entry.hankoData || '');
  if (!data) return null;
  try {
    ethers.AbiCoder.defaultAbiCoder().decode(HANKO_BYTES_ABI, data);
  } catch {
    throw new Error(`FOUNDATION_TOKEN_LISTING_HANKO_INVALID:${scopedKey}`);
  }
  return data;
};

const resolveSignerKeys = (privateKey, privateKeys) => {
  if (Array.isArray(privateKeys) && privateKeys.length > 0) return privateKeys;
  const envKeys = String(process.env.XLN_FOUNDATION_SIGNER_KEYS || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
  if (envKeys.length > 0) return envKeys;
  if (privateKey) return [privateKey];
  throw new Error('FOUNDATION_SIGNER_KEYS_REQUIRED');
};

const preflightFoundationListingAuth = (ethers, chainId, tokens, board, privateKey) => {
  const needsKeys = tokens.map(address => readPresignedTokenListingHanko(ethers, chainId, address)).some(hanko => !hanko);
  if (needsKeys) foundationBoardSigningKeys(ethers, board, resolveSignerKeys(privateKey));
};

/**
 * Build the (hankoData, actionNonce) pair for
 * EntityRegistry.foundationRegisterExternalToken(depository, tokenType, contractAddress, externalTokenId, hankoData, actionNonce).
 * `foundationNonce` is the current entityActionNonces(bytes32(1)); the action uses nonce + 1.
 */
const buildFoundationTokenListing = (ethers, {
  chainId,
  entityRegistryAddress,
  foundationNonce,
  boardEpoch = 0n,
  depository,
  tokenType,
  contractAddress,
  externalTokenId,
  privateKey,
  privateKeys,
  board,
}) => {
  const actionNonce = BigInt(foundationNonce) + 1n;
  const argumentsHash = tokenListingArgumentsHash(ethers, { depository, tokenType, contractAddress, externalTokenId });
  const actionHash = computeFoundationActionHash(ethers, {
    chainId,
    entityRegistryAddress,
    boardEpoch,
    actionType: foundationRegisterTokenAction(ethers),
    argumentsHash,
    actionNonce,
  });
  const presigned = readPresignedTokenListingHanko(ethers, chainId, contractAddress);
  if (presigned) {
    return { actionNonce, argumentsHash, actionHash, hankoData: presigned };
  }
  const signerKeys = resolveSignerKeys(privateKey, privateKeys);
  const resolvedBoard = board || parseFoundationBoardSpec(
    ethers,
    ethers.computeAddress(new ethers.SigningKey(normalizePrivateKey(signerKeys[0])).publicKey),
  );
  return {
    actionNonce,
    argumentsHash,
    actionHash,
    hankoData: encodeFoundationBoardHanko(ethers, {
      actionHash,
      board: resolvedBoard,
      privateKeys: signerKeys,
    }),
  };
};

module.exports = {
  foundationEntityId,
  foundationActionDomain,
  foundationRegisterTokenAction,
  computeFoundationActionHash,
  tokenListingArgumentsHash,
  parseFoundationBoardSpec,
  encodeFoundationBoardHanko,
  preflightFoundationListingAuth,
  resolveInitialFoundationBoard,
  buildFoundationTokenListing,
};
