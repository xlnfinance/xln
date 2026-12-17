import {
  AbiCoder,
  computeHmac,
  hexlify,
  isAddress,
  isHexString,
  randomBytes,
  verifyTypedData,
  ZeroAddress,
  type Signer,
} from 'ethers';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import {
  assertFormationNetwork,
  MAX_BOARD_DIRECTORS,
  parseFormationBoard,
  type BoardDirectorDraft,
} from './boardroom-view';

const ACTION = 'XLN_TESTNET_BOARD_SEAT_ONLY';
const VERSION = 1;
const TTL_MS = 10 * 60_000;

export type BoardConsentContext = { chainId: number; registry: string; signerId: string };
export type BoardConsentDraft = BoardConsentContext & {
  name: string;
  directors: readonly BoardDirectorDraft[];
  thresholdText: string;
};
export type BoardConsentRequest = ReturnType<typeof boardDetails> & {
  action: typeof ACTION;
  version: typeof VERSION;
  nonce: string;
  expiresAt: number;
};

function address(value: string): string {
  if (!/^0x[0-9a-f]{40}$/i.test(value) || !isAddress(value) || value === ZeroAddress) {
    throw new Error('Invalid registry or signing address.');
  }
  return value.toLowerCase();
}

function boardDetails(draft: BoardConsentDraft) {
  const { chainId, signerId, directors, thresholdText } = draft;
  if (directors.length < 2) throw new Error('A board invitation requires another signer.');
  assertFormationNetwork(chainId, directors.length);
  if (isTronChainId(chainId)) throw new Error('This network does not support registered entities.');
  const name = draft.name.trim();
  if (!name || name.length > 256 || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(name))
    throw new Error('Invalid entity name.');
  return {
    chainId,
    registry: address(draft.registry),
    name,
    ...parseFormationBoard(address(signerId), directors, thresholdText),
  };
}

// A retry of the same registration must produce the same durable intent, even after
// renewing a QR invitation. Only the scoped result enters the multi-signer import.
export function initialBoardSeed(creatorSeed: string, draft: BoardConsentDraft): string {
  if (!isHexString(creatorSeed, 64)) throw new Error('Invalid wallet seed.');
  const { chainId, registry, name, members, threshold } = boardDetails(draft);
  const scope = AbiCoder.defaultAbiCoder().encode(
    ['string', 'uint256', 'address', 'string', 'tuple(address name,uint16 weight)[]', 'uint16'],
    ['xln:initial-board-encryption:v1', chainId, registry, name, members, threshold],
  );
  return computeHmac('sha512', creatorSeed, scope);
}

export function createBoardConsent(draft: BoardConsentDraft): BoardConsentRequest {
  return {
    version: VERSION,
    action: ACTION,
    ...boardDetails(draft),
    nonce: hexlify(randomBytes(32)),
    expiresAt: Date.now() + TTL_MS,
  };
}

function exactFields<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
  );
}

function assertFresh(expiresAt: number) {
  const remaining = expiresAt - Date.now();
  if (!Number.isSafeInteger(expiresAt) || remaining <= 0 || remaining > TTL_MS) {
    throw new Error('Invalid or expired board invitation. Request a new one.');
  }
}

const requestFields = [
  'version',
  'action',
  'chainId',
  'registry',
  'name',
  'members',
  'threshold',
  'nonce',
  'expiresAt',
] as const;

function readRequest(input: unknown, context: BoardConsentContext): BoardConsentRequest {
  if (
    !exactFields(input, requestFields) ||
    input.version !== VERSION ||
    input.action !== ACTION ||
    typeof input.name !== 'string' ||
    typeof input.registry !== 'string' ||
    typeof input.expiresAt !== 'number' ||
    typeof input.threshold !== 'number' ||
    !isHexString(input.nonce, 32) ||
    !Array.isArray(input.members) ||
    input.members.length > MAX_BOARD_DIRECTORS
  ) {
    throw new Error('Invalid XLN board invitation.');
  }
  if (input.chainId !== context.chainId || address(input.registry) !== address(context.registry)) {
    throw new Error('Choose the network and registry shown in the invitation.');
  }
  assertFresh(input.expiresAt);
  const directors = input.members.map((seat: unknown) => {
    if (!exactFields(seat, ['name', 'weight']) || typeof seat.name !== 'string' || typeof seat.weight !== 'number') {
      throw new Error('Invalid board seat.');
    }
    return { address: seat.name, weight: String(seat.weight) };
  });
  const board = boardDetails({
    ...context,
    signerId: directors[0]?.address ?? '',
    name: input.name,
    directors,
    thresholdText: String(input.threshold),
  });
  return { version: VERSION, action: ACTION, ...board, nonce: input.nonce, expiresAt: input.expiresAt };
}

function requireSeat(request: BoardConsentRequest, signerId: string): string {
  const signer = address(signerId);
  if (!request.members.some((seat, index) => index > 0 && seat.name === signer)) {
    throw new Error('This key must hold an invited seat on the board.');
  }
  return signer;
}

export function parseBoardConsent(json: string, context: BoardConsentContext): BoardConsentRequest {
  if (json.length > 4096) throw new Error('Board invitation is too large.');
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error('Paste a complete XLN board invitation.');
  }
  const request = readRequest(data, context);
  requireSeat(request, context.signerId);
  return request;
}

// UI proof of possession for this invite only. It is never a frame, a payment or a corporate filing.
// Reusing a phone's signature after changing even the order of the seats must fail.
const types = {
  TestnetBoardSeatConsent: [
    { name: 'action', type: 'string' },
    { name: 'name', type: 'string' },
    { name: 'members', type: 'BoardSeat[]' },
    { name: 'threshold', type: 'uint16' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiresAt', type: 'uint64' },
  ],
  BoardSeat: [
    { name: 'name', type: 'address' },
    { name: 'weight', type: 'uint16' },
  ],
};

function domain(request: BoardConsentRequest) {
  return {
    name: 'XLN Testnet Board Consent',
    version: String(VERSION),
    chainId: request.chainId,
    verifyingContract: request.registry,
  };
}

function recoverSeat(request: BoardConsentRequest, signature: string): string {
  if (!isHexString(signature, 65)) throw new Error('Expected a board signature.');
  let signer: string;
  try {
    signer = verifyTypedData(domain(request), types, request, signature);
  } catch {
    throw new Error('Invalid signature. Scan the response from the invited signer.');
  }
  return requireSeat(request, signer);
}

export async function signBoardConsent(
  request: BoardConsentRequest,
  context: BoardConsentContext,
  signer: Signer,
): Promise<string> {
  const reviewed = readRequest(request, context);
  const seat = requireSeat(reviewed, context.signerId);
  if (address(await signer.getAddress()) !== seat) throw new Error('Unlock the invited signing key.');
  assertFresh(reviewed.expiresAt);
  const signature = await signer.signTypedData(domain(reviewed), types, reviewed);
  assertFresh(reviewed.expiresAt);
  if (recoverSeat(reviewed, signature) !== seat) throw new Error('Unexpected board signer.');
  return signature;
}

function matchDraft(request: BoardConsentRequest, draft: BoardConsentDraft): BoardConsentRequest {
  const reviewed = readRequest(request, draft);
  const board = boardDetails(draft);
  if (
    board.name !== reviewed.name ||
    board.threshold !== reviewed.threshold ||
    board.members.length !== reviewed.members.length ||
    board.members.some(
      ({ name, weight }, i) => name !== reviewed.members[i]?.name || weight !== reviewed.members[i]?.weight,
    )
  ) {
    throw new Error('The board has changed. Request new signatures.');
  }
  return reviewed;
}

export function verifyBoardConsent(request: BoardConsentRequest, draft: BoardConsentDraft, signature: string): string {
  return recoverSeat(matchDraft(request, draft), signature);
}

export function assertBoardConsents(
  request: BoardConsentRequest,
  draft: BoardConsentDraft,
  signatures: readonly string[],
): void {
  const reviewed = matchDraft(request, draft);
  const needed = reviewed.members.length - 1;
  if (signatures.length !== needed) {
    throw new Error('Every invited signer must approve this board.');
  }
  const seats = new Set<string>();
  for (const signature of signatures) seats.add(recoverSeat(reviewed, signature));
  if (seats.size !== needed) throw new Error('Each invitation requires a distinct signer.');
}
