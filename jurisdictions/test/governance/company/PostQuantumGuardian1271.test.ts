import { expect } from 'chai';
import hre from 'hardhat';

import {
  deriveWalletPqIdentity,
  signXmssDigest,
} from '../../../../core/protocol/crypto/pq-crypto.ts';
import {
  HANKO_ABI,
  addressEntityId,
  boardHashOf,
  deployEntityRegistry,
  deriveHardhatPrivateKey,
  encodeBoard,
} from '../../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { loadFixture } = networkHelpers;
const abi = ethers.AbiCoder.defaultAbiCoder();

const ERC1271_MAGIC = '0x1626ba7e';
const ERC1271_INVALID = '0xffffffff';
const ROOT_EPOCH_0 = Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + 7) & 0xff);
const ROOT_EPOCH_1 = Uint8Array.from({ length: 32 }, (_, i) => (i * 17 + 19) & 0xff);

type Claim = [entityId: string, entityIndexes: number[], weights: number[], threshold: number];

const packSignatures = (hash: string, privateKeys: string[]): string => {
  if (privateKeys.length === 0) return '0x';
  const signatures = privateKeys.map((key) => new ethers.SigningKey(key).sign(ethers.getBytes(hash)));
  const recoveryBits = new Uint8Array(Math.ceil(signatures.length / 8));
  signatures.forEach((signature, index) => {
    if (signature.v === 28) recoveryBits[Math.floor(index / 8)]! |= 1 << (index % 8);
  });
  return ethers.concat([...signatures.flatMap((s) => [s.r, s.s]), ethers.hexlify(recoveryBits)]);
};

const buildMemberHanko = (
  hash: string,
  privateKeys: string[],
  placeholders: string[],
  claims: Claim[],
  memberSignatures: string[],
): string => abi.encode(
  HANKO_ABI,
  [[placeholders, packSignatures(hash, privateKeys), claims.map(([id, idx, w, t]) => [id, idx, w, t, 0, 0, 0]), memberSignatures]],
);

describe('PostQuantumGuardian1271: XMSS-Keccak256 ERC-1271 & HankoVerifier', function () {
  async function fixture() {
    const signers = await ethers.getSigners();
    const pq0 = await deriveWalletPqIdentity(ROOT_EPOCH_0, { account: 0, epoch: 0, xmssHeight: 6 });
    const pq1 = await deriveWalletPqIdentity(ROOT_EPOCH_1, { account: 0, epoch: 1, xmssHeight: 6 });

    const Factory = await ethers.getContractFactory('PostQuantumGuardian1271');
    const guardian = await Factory.deploy(
      pq0.guardianInitArgs.initialEpoch,
      pq0.guardianInitArgs.initialXmssRoot,
      pq0.guardianInitArgs.initialPubSeed,
      pq0.guardianInitArgs.initialXmssHeight,
      pq0.guardianInitArgs.initialMlDsa65PublicKeyHash,
      ethers.ZeroAddress,
    );
    await guardian.waitForDeployment();
    const guardianAddress = await guardian.getAddress();
    const deployedCode = await ethers.provider.getCode(guardianAddress);
    const registry = await deployEntityRegistry(signers[0]!.address);
    return { signers, pq0, pq1, guardian, guardianAddress, deployedCode, registry };
  }

  it('stays compact (< 3 KB runtime bytecode) and verifies valid XMSS-Keccak256 signatures', async function () {
    const { pq0, guardian, deployedCode } = await loadFixture(fixture);
    const byteSize = (deployedCode.length - 2) / 2;
    expect(byteSize).to.be.lessThan(3072);

    const hash = ethers.keccak256(ethers.toUtf8Bytes('xln-pq-erc1271-valid'));
    const domainDigest = await guardian.computeErc1271Digest(hash);
    for (const leafIndex of [0, 3, 63]) {
      const sig = ethers.hexlify(signXmssDigest(pq0.xmss, leafIndex, domainDigest));
      expect(await guardian.isValidSignature(hash, sig)).to.equal(ERC1271_MAGIC);
      // Raw (un-domain-separated) signature must be rejected.
      const rawSig = ethers.hexlify(signXmssDigest(pq0.xmss, leafIndex, hash));
      expect(await guardian.isValidSignature(hash, rawSig)).to.equal(ERC1271_INVALID);
    }
  });

  it('rejects tampered digests, WOTS nodes, leaf indexes, proofs, and unconfigured ML-DSA-65', async function () {
    const { pq0, guardian } = await loadFixture(fixture);
    const hash = ethers.keccak256(ethers.toUtf8Bytes('xln-pq-erc1271-invalid'));
    const otherHash = ethers.keccak256(ethers.toUtf8Bytes('xln-pq-erc1271-other'));
    const valid = signXmssDigest(pq0.xmss, 2, await guardian.computeErc1271Digest(hash));

    expect(await guardian.isValidSignature(otherHash, ethers.hexlify(valid))).to.equal(ERC1271_INVALID);

    const badWots = new Uint8Array(valid);
    badWots[5 + 11] = (badWots[5 + 11] ?? 0) ^ 0x01;
    expect(await guardian.isValidSignature(hash, ethers.hexlify(badWots))).to.equal(ERC1271_INVALID);

    const badLeaf = new Uint8Array(valid);
    badLeaf[4] = (badLeaf[4] ?? 0) ^ 0x01;
    expect(await guardian.isValidSignature(hash, ethers.hexlify(badLeaf))).to.equal(ERC1271_INVALID);

    const badProof = new Uint8Array(valid);
    badProof[2149 + 5] = (badProof[2149 + 5] ?? 0) ^ 0x80;
    expect(await guardian.isValidSignature(hash, ethers.hexlify(badProof))).to.equal(ERC1271_INVALID);

    expect(await guardian.isValidSignature(hash, ethers.hexlify(valid.subarray(0, 100)))).to.equal(ERC1271_INVALID);

    // Mode 0x02 must fail cleanly without fallback when precompile is zero.
    const mode02 = new Uint8Array(1 + 1952 + 3309);
    mode02[0] = 0x02;
    expect(await guardian.isValidSignature(hash, ethers.hexlify(mode02))).to.equal(ERC1271_INVALID);
  });

  it('rotates epochs with strict monotonic replay protection and ERC-1271 domain separation', async function () {
    const { pq0, pq1, guardian } = await loadFixture(fixture);
    const args1 = pq1.guardianInitArgs;
    const digest = await guardian.computeRotationDigest(
      0,
      1,
      args1.initialXmssRoot,
      args1.initialPubSeed,
      args1.initialXmssHeight,
      args1.initialMlDsa65PublicKeyHash,
    );
    const rotSig0 = ethers.hexlify(signXmssDigest(pq0.xmss, 0, digest));
    // Cross-domain adversarial checks:
    // 1. A rotateEpoch signature MUST be rejected by isValidSignature(rotationDigest, sig).
    expect(await guardian.isValidSignature(digest, rotSig0)).to.equal(ERC1271_INVALID);
    // 2. An ERC-1271 signature over rotationDigest MUST be rejected by rotateEpoch.
    const erc1271SigOverRotDigest = ethers.hexlify(
      signXmssDigest(pq0.xmss, 0, await guardian.computeErc1271Digest(digest)),
    );
    expect(await guardian.isValidSignature(digest, erc1271SigOverRotDigest)).to.equal(ERC1271_MAGIC);
    await expect(
      guardian.rotateEpoch(
        1,
        args1.initialXmssRoot,
        args1.initialPubSeed,
        args1.initialXmssHeight,
        args1.initialMlDsa65PublicKeyHash,
        erc1271SigOverRotDigest,
      ),
    ).to.be.revertedWithCustomError(guardian, 'InvalidRotationSignature');

    // Skipping epoch must revert.
    await expect(
      guardian.rotateEpoch(
        2,
        args1.initialXmssRoot,
        args1.initialPubSeed,
        args1.initialXmssHeight,
        args1.initialMlDsa65PublicKeyHash,
        rotSig0,
      ),
    ).to.be.revertedWithCustomError(guardian, 'InvalidNextEpoch');

    // Forged signature must revert.
    const badSig = ethers.hexlify(signXmssDigest(pq1.xmss, 0, digest));
    await expect(
      guardian.rotateEpoch(
        1,
        args1.initialXmssRoot,
        args1.initialPubSeed,
        args1.initialXmssHeight,
        args1.initialMlDsa65PublicKeyHash,
        badSig,
      ),
    ).to.be.revertedWithCustomError(guardian, 'InvalidRotationSignature');

    // Valid rotation succeeds.
    await guardian.rotateEpoch(
      1,
      args1.initialXmssRoot,
      args1.initialPubSeed,
      args1.initialXmssHeight,
      args1.initialMlDsa65PublicKeyHash,
      rotSig0,
    );
    expect(await guardian.epoch()).to.equal(1);
    expect(await guardian.xmssRoot()).to.equal(args1.initialXmssRoot);

    // Replay of epoch 0 -> 1 must revert.
    await expect(
      guardian.rotateEpoch(
        1,
        args1.initialXmssRoot,
        args1.initialPubSeed,
        args1.initialXmssHeight,
        args1.initialMlDsa65PublicKeyHash,
        rotSig0,
      ),
    ).to.be.revertedWithCustomError(guardian, 'InvalidNextEpoch');

    // Epoch 0 signature no longer validates; epoch 1 signature does.
    const msg = ethers.keccak256(ethers.toUtf8Bytes('post-rotation-check'));
    const postDigest = await guardian.computeErc1271Digest(msg);
    expect(await guardian.isValidSignature(msg, ethers.hexlify(signXmssDigest(pq0.xmss, 1, postDigest)))).to.equal(ERC1271_INVALID);
    expect(await guardian.isValidSignature(msg, ethers.hexlify(signXmssDigest(pq1.xmss, 1, postDigest)))).to.equal(ERC1271_MAGIC);
  });

  it('acts as a live ERC-1271 board member inside EntityRegistry / HankoVerifier', async function () {
    const { signers, pq0, guardian, guardianAddress, registry } = await loadFixture(fixture);
    const guardianId = addressEntityId(guardianAddress);
    const eoa = signers[1]!;
    const soloId = boardHashOf(encodeBoard(1, [guardianAddress], [1]));
    const mixedId = boardHashOf(encodeBoard(2, [guardianAddress, eoa.address], [1, 1]));

    const hash = ethers.keccak256(ethers.toUtf8Bytes('hanko-pq-guardian-member'));
    const xmssSig = ethers.hexlify(signXmssDigest(pq0.xmss, 4, await guardian.computeErc1271Digest(hash)));

    const soloHanko = buildMemberHanko(hash, [], [guardianId], [[soloId, [0], [1], 1]], [xmssSig]);
    expect(await registry.verifyHankoSignature(soloHanko, hash)).to.deep.equal([soloId, true]);

    const mixedHanko = buildMemberHanko(
      hash,
      [deriveHardhatPrivateKey(1)],
      [guardianId],
      [[mixedId, [0, 1], [1, 1], 2]],
      [xmssSig],
    );
    expect(await registry.verifyHankoSignature(mixedHanko, hash)).to.deep.equal([mixedId, true]);

    const badSig = signXmssDigest(
      pq0.xmss,
      4,
      await guardian.computeErc1271Digest(ethers.keccak256(ethers.toUtf8Bytes('wrong'))),
    );
    const badHanko = buildMemberHanko(hash, [], [guardianId], [[soloId, [0], [1], 1]], [ethers.hexlify(badSig)]);
    expect(await registry.verifyHankoSignature(badHanko, hash)).to.deep.equal([ethers.ZeroHash, false]);
  });
});
