import { describe, expect, it } from 'bun:test';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { AbiCoder, getBytes, keccak256 } from 'ethers';
import {
  XMSS_MODE_BYTE,
  XmssLeafAllocator,
  computePqGuardianErc1271Digest,
  derivePqRootFromWalletSeed,
  deriveWalletPqIdentity,
  hybridKemDecapsulate,
  hybridKemEncapsulate,
  signMlDsa65,
  signXmssDigest,
  verifyMlDsa65,
  verifyXmssDigest,
} from '../../../protocol/crypto/pq-crypto';

const ROOT_A = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const ROOT_B = Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 0xff);
const digestOf = (label: string): Uint8Array => keccak_256(new TextEncoder().encode(label));

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

describe('pq-crypto', () => {
  it('derives deterministic and domain-separated PQ identities from rootKey', async () => {
    const id1 = await deriveWalletPqIdentity(ROOT_A, { account: 0, epoch: 0, xmssHeight: 4 });
    const id2 = await deriveWalletPqIdentity(ROOT_A, { account: 0, epoch: 0, xmssHeight: 4 });
    const otherEpoch = await deriveWalletPqIdentity(ROOT_A, { account: 0, epoch: 1, xmssHeight: 4 });
    const otherAccount = await deriveWalletPqIdentity(ROOT_A, { account: 1, epoch: 0, xmssHeight: 4 });
    const otherRoot = await deriveWalletPqIdentity(ROOT_B, { account: 0, epoch: 0, xmssHeight: 4 });

    expect(bytesEqual(id1.mlDsa65.publicKey, id2.mlDsa65.publicKey)).toBe(true);
    expect(id1.mlDsa65.publicKeyHash).toBe(id2.mlDsa65.publicKeyHash);
    expect(bytesEqual(id1.hybridKem.publicKey.mlKemPublicKey, id2.hybridKem.publicKey.mlKemPublicKey)).toBe(true);
    expect(bytesEqual(id1.hybridKem.publicKey.x25519PublicKey, id2.hybridKem.publicKey.x25519PublicKey)).toBe(true);
    expect(id1.xmss.rootHex).toBe(id2.xmss.rootHex);
    expect(id1.xmss.pubSeedHex).toBe(id2.xmss.pubSeedHex);

    for (const distinct of [otherEpoch, otherAccount, otherRoot]) {
      expect(distinct.mlDsa65.publicKeyHash).not.toBe(id1.mlDsa65.publicKeyHash);
      expect(distinct.xmss.rootHex).not.toBe(id1.xmss.rootHex);
      expect(bytesEqual(distinct.hybridKem.publicKey.mlKemPublicKey, id1.hybridKem.publicKey.mlKemPublicKey)).toBe(false);
    }

    const r1 = derivePqRootFromWalletSeed('test-wallet-seed-phrase');
    const r2 = derivePqRootFromWalletSeed('test-wallet-seed-phrase');
    expect(r1.length).toBe(32);
    expect(bytesEqual(r1, r2)).toBe(true);
    expect(() => derivePqRootFromWalletSeed('')).toThrow('PQ_WALLET_SEED_INVALID');
  });

  it('signs and verifies FIPS 204 ML-DSA-65 messages and rejects tampering', async () => {
    const id = await deriveWalletPqIdentity(ROOT_A, { xmssHeight: 4 });
    const other = await deriveWalletPqIdentity(ROOT_B, { xmssHeight: 4 });
    expect(id.mlDsa65.publicKey.length).toBe(1952);

    const msg = new TextEncoder().encode('xln-pq-ml-dsa-65-check');
    const sig = signMlDsa65(msg, id.mlDsa65.secretKey);
    expect(sig.length).toBe(3309);
    expect(verifyMlDsa65(sig, msg, id.mlDsa65.publicKey)).toBe(true);

    const badMsg = new Uint8Array(msg);
    badMsg[0] = (badMsg[0] ?? 0) ^ 0x01;
    expect(verifyMlDsa65(sig, badMsg, id.mlDsa65.publicKey)).toBe(false);

    const badSig = new Uint8Array(sig);
    badSig[42] = (badSig[42] ?? 0) ^ 0x80;
    expect(verifyMlDsa65(badSig, msg, id.mlDsa65.publicKey)).toBe(false);

    expect(verifyMlDsa65(sig, msg, other.mlDsa65.publicKey)).toBe(false);
  });

  it('establishes hybrid X25519 + ML-KEM-768 shared secrets and rejects mismatches', async () => {
    const recipient = await deriveWalletPqIdentity(ROOT_A, { xmssHeight: 4 });
    const other = await deriveWalletPqIdentity(ROOT_B, { xmssHeight: 4 });

    const { ciphertext, sharedSecret: senderSecret } = hybridKemEncapsulate(recipient.hybridKem.publicKey);
    const receiverSecret = hybridKemDecapsulate(ciphertext, recipient.hybridKem.secretKey, recipient.hybridKem.publicKey);
    expect(senderSecret.length).toBe(32);
    expect(bytesEqual(senderSecret, receiverSecret)).toBe(true);

    // Without explicit public key argument, decapsulate must derive identical secret.
    const receiverDerived = hybridKemDecapsulate(ciphertext, recipient.hybridKem.secretKey);
    expect(bytesEqual(senderSecret, receiverDerived)).toBe(true);

    // Wrong recipient must not recover the shared secret.
    const wrongRecipient = hybridKemDecapsulate(ciphertext, other.hybridKem.secretKey);
    expect(bytesEqual(senderSecret, wrongRecipient)).toBe(false);

    // Tampered ML-KEM ciphertext must yield a different combined secret.
    const badMlKemCt = new Uint8Array(ciphertext.mlKemCipherText);
    badMlKemCt[0] = (badMlKemCt[0] ?? 0) ^ 0x01;
    const tamperedKem = hybridKemDecapsulate(
      { ...ciphertext, mlKemCipherText: badMlKemCt },
      recipient.hybridKem.secretKey,
    );
    expect(bytesEqual(senderSecret, tamperedKem)).toBe(false);

    // Tampered X25519 ephemeral key must yield a different combined secret.
    const badEphPub = new Uint8Array(other.hybridKem.publicKey.x25519PublicKey);
    const tamperedEc = hybridKemDecapsulate(
      { ...ciphertext, x25519EphemeralPublicKey: badEphPub },
      recipient.hybridKem.secretKey,
    );
    expect(bytesEqual(senderSecret, tamperedEc)).toBe(false);
  });

  it('signs and verifies XMSS-Keccak256 digests and rejects forged leaves/nibbles', async () => {
    const id = await deriveWalletPqIdentity(ROOT_A, { xmssHeight: 6 });
    expect(id.xmss.leafCount).toBe(64);
    const digest = digestOf('xln-xmss-test-digest');

    for (const leafIndex of [0, 1, 7, 63]) {
      const sig = signXmssDigest(id.xmss, leafIndex, digest);
      expect(sig.length).toBe(2149 + 6 * 32);
      expect(sig[0]).toBe(XMSS_MODE_BYTE);
      expect(verifyXmssDigest(digest, sig, id.xmss.root, id.xmss.pubSeed, 6)).toBe(true);
    }

    const sig = signXmssDigest(id.xmss, 5, digest);
    const wrongDigest = digestOf('xln-xmss-other-digest');
    expect(verifyXmssDigest(wrongDigest, sig, id.xmss.root, id.xmss.pubSeed, 6)).toBe(false);

    // Flip one byte inside a WOTS+ chain signature node.
    const badWots = new Uint8Array(sig);
    badWots[5 + 32 * 3 + 7] = (badWots[5 + 32 * 3 + 7] ?? 0) ^ 0x01;
    expect(verifyXmssDigest(digest, badWots, id.xmss.root, id.xmss.pubSeed, 6)).toBe(false);

    // Mutate the claimed leaf index header.
    const badLeaf = new Uint8Array(sig);
    badLeaf[4] = (badLeaf[4] ?? 0) ^ 0x01;
    expect(verifyXmssDigest(digest, badLeaf, id.xmss.root, id.xmss.pubSeed, 6)).toBe(false);

    // Flip one Merkle proof byte.
    const badProof = new Uint8Array(sig);
    badProof[2149 + 10] = (badProof[2149 + 10] ?? 0) ^ 0x40;
    expect(verifyXmssDigest(digest, badProof, id.xmss.root, id.xmss.pubSeed, 6)).toBe(false);

    // Out-of-range leaf index throws loudly.
    expect(() => signXmssDigest(id.xmss, 64, digest)).toThrow('PQ_XMSS_LEAF_OUT_OF_RANGE');
  });

  it('computes domain-separated ERC-1271 guardian digest matching Solidity abi.encode', () => {
    const guardian = '0x1111111111111111111111111111111111111111';
    const appHash = `0x${'ab'.repeat(32)}`;
    const expected = getBytes(
      keccak256(
        AbiCoder.defaultAbiCoder().encode(
          ['bytes32', 'uint256', 'address', 'uint32', 'bytes32'],
          [keccak256(new TextEncoder().encode('XLN_PQ_GUARDIAN_ERC1271')), 1n, guardian, 7, appHash],
        ),
      ),
    );
    const actual = computePqGuardianErc1271Digest(1, guardian, 7, appHash);
    expect(bytesEqual(actual, expected)).toBe(true);
    expect(bytesEqual(computePqGuardianErc1271Digest(1n, guardian, 7, appHash), expected)).toBe(true);
    expect(bytesEqual(computePqGuardianErc1271Digest(10, guardian, 7, appHash), expected)).toBe(false);
    expect(bytesEqual(computePqGuardianErc1271Digest(1, guardian, 8, appHash), expected)).toBe(false);
    expect(() => computePqGuardianErc1271Digest(0, guardian, 7, appHash)).toThrow('PQ_CHAIN_ID_INVALID');
  });

  it('isolates derived PQ key trees across different chainId and guardian domains', async () => {
    const guardianA = '0x1111111111111111111111111111111111111111';
    const guardianB = '0x2222222222222222222222222222222222222222';
    const base = await deriveWalletPqIdentity(ROOT_A, { account: 0, epoch: 0, xmssHeight: 4 });
    const chain1 = await deriveWalletPqIdentity(ROOT_A, {
      account: 0,
      epoch: 0,
      xmssHeight: 4,
      domain: { chainId: 1, guardianAddress: guardianA },
    });
    const chain1Same = await deriveWalletPqIdentity(ROOT_A, {
      account: 0,
      epoch: 0,
      xmssHeight: 4,
      domain: { chainId: 1n, guardianAddress: guardianA },
    });
    const chain137 = await deriveWalletPqIdentity(ROOT_A, {
      account: 0,
      epoch: 0,
      xmssHeight: 4,
      domain: { chainId: 137, guardianAddress: guardianA },
    });
    const otherGuardian = await deriveWalletPqIdentity(ROOT_A, {
      account: 0,
      epoch: 0,
      xmssHeight: 4,
      domain: { chainId: 1, guardianAddress: guardianB },
    });

    expect(chain1.xmss.rootHex).toBe(chain1Same.xmss.rootHex);
    expect(chain1.mlDsa65.publicKeyHash).toBe(chain1Same.mlDsa65.publicKeyHash);
    for (const distinct of [base, chain137, otherGuardian]) {
      expect(distinct.xmss.rootHex).not.toBe(chain1.xmss.rootHex);
      expect(distinct.mlDsa65.publicKeyHash).not.toBe(chain1.mlDsa65.publicKeyHash);
    }
  });

  it('allocates XMSS leaves strictly monotonically and rejects reuse or exhaustion', () => {
    const allocator = new XmssLeafAllocator(3);
    expect(allocator.getNextLeaf()).toBe(0);
    expect(allocator.allocate()).toBe(0);
    expect(allocator.allocate()).toBe(1);
    expect(allocator.getNextLeaf()).toBe(2);
    expect(() => allocator.claim(1)).toThrow('PQ_XMSS_LEAF_REUSED');
    expect(allocator.claim(2)).toBe(2);
    expect(allocator.getNextLeaf()).toBe(3);
    expect(() => allocator.allocate()).toThrow('PQ_XMSS_LEAVES_EXHAUSTED');

    const restored = new XmssLeafAllocator(3, allocator.getNextLeaf());
    expect(() => restored.allocate()).toThrow('PQ_XMSS_LEAVES_EXHAUSTED');
    expect(() => new XmssLeafAllocator(3, 4)).toThrow('PQ_XMSS_START_LEAF_INVALID');
  });
});
