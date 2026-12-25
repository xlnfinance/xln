import { hexlify, toUtf8Bytes } from 'ethers';

import { computeFrameHash } from '../../../core/account/consensus/frame/hash';
import { signAccountFrame } from '../../../core/account/crypto';
import type { EntityState } from '../../../core/entity/types';
import { buildQuorumHanko } from '../../../core/hanko/signing';
import { computeHtlcEnvelopeContextHash } from '../../../core/protocol/htlc/codec/envelope';
import { encryptOpaqueHtlcBytes, HTLC_OPAQUE_CIPHERTEXT_VERSION, type OpaqueHtlcCiphertext } from '../../../core/protocol/htlc/multi-recipient';
import type { RoutedEntityInput } from '../../../core/runtime/types';
import type { AccountFrame, AccountTx } from '../../../core/types/account';
import type { FixtureRuntime } from './lifecycle';

type Lock = Extract<AccountTx, { type: 'htlc_lock' }>;

const word = (text: string): string => hexlify(toUtf8Bytes(text.padEnd(32, '.')));
const bytes = (...parts: ReadonlyArray<string | readonly number[] | Uint8Array>): Uint8Array =>
  Uint8Array.from(parts.flatMap(part => [...(typeof part === 'string' ? toUtf8Bytes(part) : part)]));
const hex = (value: string): number[] => (value.slice(2).match(/../g) ?? []).map(pair => Number.parseInt(pair, 16));
const text = (value: Uint8Array): Uint8Array => bytes([value.length >> 8, value.length & 255], value);
const final = (secret: string, flags: number, ...rest: Uint8Array[]) => bytes('XLON', [2, 1], hex(secret), [flags], ...rest);
const forward = (nextHop: string, amount: number, inner: Uint8Array) =>
  bytes('XLON', [2, 2], text(toUtf8Bytes(nextHop)), Array<number>(31).fill(0), [amount], [0, 0, inner.length >> 8, inner.length & 255], inner);
const INNER = bytes('XLMR', [1, 0, 0, 0, 48], Array<number>(48).fill(7));

/**
 * What a payer can put inside the encrypted layer, where no door can look. Each opens with the right key of
 * the Hub, apart from the first two.
 */
const LAYERS: Readonly<Record<string, (secret: string, hubId: string) => Uint8Array | string>> = {
  lowOrderKey: () => 'A'.repeat(64),
  otherKey: () => btoa(String.fromCharCode(...Array<number>(48).fill(9))),
  empty: () => bytes(),
  header: () => bytes('XLON', [2]),
  unknownKind: () => bytes('XLON', [2, 9]),
  otherSecret: () => final(word('other'), 0),
  unknownFlags: secret => final(secret, 4),
  trailing: secret => final(secret, 0, bytes([0])),
  noTime: secret => final(secret, 2, bytes(Array<number>(8).fill(0))),
  hugeTime: secret => final(secret, 2, bytes(Array<number>(8).fill(255))),
  note: secret => final(secret, 1, text(toUtf8Bytes('€'.repeat(85)))),
  longNote: secret => final(secret, 1, text(toUtf8Bytes('€'.repeat(86)))),
  markedNote: secret => final(secret, 1, text(bytes([0xef, 0xbb, 0xbf], 'note'))),
  zeroNote: secret => final(secret, 1, text(bytes([0], 'note'))),
  brokenNote: secret => final(secret, 1, text(bytes([0xc3, 0x28]))),
  loneSurrogate: secret => final(secret, 1, text(bytes([0xed, 0xa0, 0x80]))),
  junkHop: () => forward('x', 1, INNER),
  upperHop: () => forward(`0x${'AB'.repeat(32)}`, 1, INNER),
  unknownHop: () => forward(word('nobody'), 1, INNER),
  ownHop: (_secret, hubId) => forward(hubId, 1, INNER),
  freeForward: (_secret, hubId) => forward(hubId, 0, INNER),
  junkInner: () => forward(word('nobody'), 1, bytes('XLMR', [1, 0, 0, 0, 1, 7])),
};
export const LAYER_NAMES = Object.keys(LAYERS);

export const sealFor = (hub: EntityState, payer: string, lock: Lock['data'], secret: string, name: string): OpaqueHtlcCiphertext => {
  const layer = LAYERS[name]!(secret, hub.entityId);
  if (typeof layer === 'string') return { version: HTLC_OPAQUE_CIPHERTEXT_VERSION, ciphertext: layer };
  return encryptOpaqueHtlcBytes(layer, hub.entityEncryptionPublicKey, computeHtlcEnvelopeContextHash({
    fromEntityId: payer, toEntityId: hub.entityId, domain: hub.accounts.get(payer)!.state.domain, hashlock: lock.hashlock,
    tokenId: lock.tokenId, amount: lock.amount, timelock: lock.timelock, revealBeforeHeight: lock.revealBeforeHeight,
  }), word('ephemeral'));
};

/** The peer changes its own next frame and signs what it made of it: nothing but the rules of the Account can refuse this. */
export const signAgain = async (
  user: FixtureRuntime, author: EntityState, sent: readonly RoutedEntityInput[], change: (frame: AccountFrame) => void,
): Promise<RoutedEntityInput[]> => {
  const [input] = structuredClone(sent) as RoutedEntityInput[];
  const tx = input?.entityTxs?.[0];
  if (!input || tx?.type !== 'accountInput' || tx.data.kind !== 'ack_frame') return input ? [input] : [];
  const { proposal } = tx.data;
  change(proposal.frame);
  proposal.frame.stateHash = computeFrameHash(proposal.frame);
  const signerId = author.config.validators[0]!;
  const signature = signAccountFrame(user.env, signerId, proposal.frame.stateHash);
  proposal.frameHanko = await buildQuorumHanko(user.env, author.entityId, proposal.frame.stateHash, [{ signerId, signature }], author.config);
  return [input];
};
