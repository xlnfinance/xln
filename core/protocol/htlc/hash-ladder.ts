import { ethers } from 'ethers';

export const HASHLADDER_MAX_FILL_RATIO = 0xffff;
const HASHLADDER_MAX_NIBBLE = 15;

const HEX_32_RE = /^0x[0-9a-fA-F]{64}$/;

type HashLadderCommitment = {
  fullHash: string;
  partialRoot: string;
};

/** One value for each of the four nibbles of a fill ratio, the highest nibble first. */
type PerNibble = [string, string, string, string];

type HashLadderSecrets = {
  fullSecret: string;
  nibbleBases: PerNibble;
};

export type HashLadderProof = HashLadderCommitment & HashLadderSecrets;

type DecodedHashLadderBinary = {
  fillRatio: number;
  fullSecret?: string;
  reveals?: PerNibble;
};

export type HashLadderReveal = DecodedHashLadderBinary & { binary: string };

function hashNode(node: string): string {
  if (!HEX_32_RE.test(node)) throw new Error(`HASHLADDER_INVALID_NODE:${node}`);
  return ethers.keccak256(node);
}

function hashSteps(node: string, steps: number): string {
  let result = node;
  for (let i = 0; i < steps; i += 1) result = hashNode(result);
  return result;
}

function assertValidFillRatio(fillRatio: number): number {
  if (
    typeof fillRatio !== 'number' ||
    !Number.isSafeInteger(fillRatio) ||
    fillRatio < 0 ||
    fillRatio > HASHLADDER_MAX_FILL_RATIO
  ) {
    throw new Error(`HASHLADDER_RATIO_INVALID:${String(fillRatio)}`);
  }
  return fillRatio;
}

const nibbleAt = (fillRatio: number, index: number): number => (fillRatio >> (12 - 4 * index)) & 0x0f;

const partialRootFromRoots = (roots: readonly string[]): string =>
  ethers.keccak256(ethers.solidityPacked(['bytes32', 'bytes32', 'bytes32', 'bytes32'], roots));

export function buildHashLadderProof(seed: string): HashLadderProof {
  const secretFor = (suffix: string): string => ethers.keccak256(ethers.toUtf8Bytes(`${seed}:${suffix}`));
  const fullSecret = secretFor('full');
  const nibbleBases: PerNibble = [secretFor('n0'), secretFor('n1'), secretFor('n2'), secretFor('n3')];
  return {
    fullSecret,
    nibbleBases,
    fullHash: hashNode(fullSecret),
    partialRoot: partialRootFromRoots(nibbleBases.map(base => hashSteps(base, HASHLADDER_MAX_NIBBLE))),
  };
}

export function revealHashLadder(proof: HashLadderProof, fillRatio: number): HashLadderReveal {
  const ratio = assertValidFillRatio(fillRatio);
  if (ratio === 0) {
    return { fillRatio: 0, binary: '0x' };
  }
  if (ratio === HASHLADDER_MAX_FILL_RATIO) {
    return { fillRatio: ratio, binary: proof.fullSecret, fullSecret: proof.fullSecret };
  }
  const reveals = proof.nibbleBases.map((base, index) =>
    hashSteps(base, HASHLADDER_MAX_NIBBLE - nibbleAt(ratio, index))) as PerNibble;
  return {
    fillRatio: ratio,
    binary: encodeHashLadderPartialBinary(ratio, reveals),
    reveals,
  };
}

export function encodeHashLadderPartialBinary(fillRatio: number, reveals: readonly string[]): string {
  const ratio = assertValidFillRatio(fillRatio);
  if (ratio <= 0 || ratio >= HASHLADDER_MAX_FILL_RATIO) {
    throw new Error(`HASHLADDER_PARTIAL_RATIO_INVALID:${ratio}`);
  }
  if (reveals.length !== 4 || reveals.some(reveal => !HEX_32_RE.test(reveal))) {
    throw new Error('HASHLADDER_PARTIAL_REVEALS_INVALID');
  }
  const ratioHex = ratio.toString(16).padStart(4, '0');
  return `0x${ratioHex}${reveals.map(reveal => reveal.slice(2)).join('')}`;
}

export function decodeHashLadderBinary(binary?: string): DecodedHashLadderBinary {
  const value = String(binary || '0x').toLowerCase();
  if (value === '0x') return { fillRatio: 0 };
  if (!value.startsWith('0x') || value.length % 2 !== 0) {
    throw new Error('HASHLADDER_BINARY_INVALID_HEX');
  }
  const byteLength = (value.length - 2) / 2;
  if (byteLength === 32) {
    if (!HEX_32_RE.test(value)) throw new Error('HASHLADDER_FULL_BINARY_INVALID');
    return { fillRatio: HASHLADDER_MAX_FILL_RATIO, fullSecret: value };
  }
  if (byteLength !== 130) {
    throw new Error(`HASHLADDER_BINARY_INVALID_LENGTH:${byteLength}`);
  }
  const fillRatio = Number.parseInt(value.slice(2, 6), 16);
  if (!Number.isInteger(fillRatio) || fillRatio <= 0 || fillRatio >= HASHLADDER_MAX_FILL_RATIO) {
    throw new Error(`HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:${fillRatio}`);
  }
  const reveals = [0, 1, 2, 3].map(index => {
    const start = 6 + index * 64;
    return `0x${value.slice(start, start + 64)}`;
  }) as PerNibble;
  if (reveals.some(reveal => !HEX_32_RE.test(reveal))) {
    throw new Error('HASHLADDER_PARTIAL_BINARY_REVEALS_INVALID');
  }
  return { fillRatio, reveals };
}

export function verifyHashLadderBinary(commitment: HashLadderCommitment, binary?: string): DecodedHashLadderBinary {
  const decoded = decodeHashLadderBinary(binary);
  const { fillRatio, fullSecret, reveals } = decoded;
  const matches = (computed: string, committed: string): boolean => computed.toLowerCase() === committed.toLowerCase();
  // A binary holds one of three forms: nothing filled, the full secret, or one reveal for each nibble.
  const ok = fullSecret ? matches(hashNode(fullSecret), commitment.fullHash)
    : !reveals || matches(
      partialRootFromRoots(reveals.map((reveal, index) => hashSteps(reveal, nibbleAt(fillRatio, index)))),
      commitment.partialRoot,
    );
  if (!ok) throw new Error('HASHLADDER_BINARY_VERIFY_FAILED');
  return decoded;
}
