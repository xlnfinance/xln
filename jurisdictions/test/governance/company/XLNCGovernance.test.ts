import { expect } from 'chai';
import hre from 'hardhat';
import {
  addressEntityId,
  buildClaimsHanko,
  buildSingleSignerHanko,
  deployEntityRegistry,
  deriveHardhatPrivateKey,
  encodeBoard,
} from '../../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const foundation = ethers.zeroPadValue('0x01', 32);
const founder = new ethers.Wallet(deriveHardhatPrivateKey(0));
const DAY = 86400;
const sign = (digest: string) => buildSingleSignerHanko(foundation, digest, founder.privateKey);

async function setup() {
  const registry = await deployEntityRegistry(founder.address);
  const operator = ethers.Wallet.createRandom();
  const validator = ethers.Wallet.createRandom();
  const factory = await ethers.getContractFactory('XLNCGovernance');
  const gov = await factory.deploy(await registry.getAddress(), operator.address, validator.address);
  await gov.waitForDeployment();
  return { registry, gov, operator, validator };
}

type Deployment = Awaited<ReturnType<typeof setup>>;
type Operator = Pick<Deployment, 'operator' | 'validator'>;
const time = async () => (await networkHelpers.time.latest()) + 6 * DAY;

function grow(old: Operator[], count: number) {
  const next = [...old];
  while (next.length < count)
    next.push({ operator: ethers.Wallet.createRandom(), validator: ethers.Wallet.createRandom() });
  return next.sort((a, b) => (BigInt(a.validator.address) < BigInt(b.validator.address) ? -1 : 1));
}

const seats = (list: Operator[]) => list.map(s => ({ operator: s.operator.address, validator: s.validator.address }));
async function queue({ gov }: Deployment, next: Operator[], authorize = sign) {
  const proposed = seats(next);
  const expiry = await time();
  const sig = authorize(await gov.proposalHash(proposed, expiry));
  await (await gov.propose(proposed, expiry, sig)).wait();
  return proposed;
}

async function proofs({ gov }: Deployment, old: Operator[], next: Operator[]) {
  const after = (await gov.pending()).afterBlock;
  await networkHelpers.mine(Number(after) - (await networkHelpers.time.latestBlock()) + 1, { interval: 30 });
  const approval = ethers.getBytes(await gov.challenge(after, false));
  const ready = ethers.getBytes(await gov.challenge(after, true));
  const voters = old.slice(0, Math.ceil((2 * old.length) / 3));
  voters.push(
    ...next.filter(
      n => !old.some(o => o.operator.address === n.operator.address && o.validator.address === n.validator.address),
    ),
  );
  const votes = await Promise.all(voters.map(s => s.operator.signMessage(approval)));
  const signatures = await Promise.all(next.map(s => s.validator.signMessage(ready)));
  return { after, votes, signatures };
}

async function elect({ registry }: Deployment, size: number, authorize = sign) {
  const threshold = Math.ceil((2 * size) / 3);
  const keys = Array.from({ length: size }, (_, i) => new ethers.Wallet(deriveHardhatPrivateKey(i + 1)));
  const weights = keys.map(() => 1);
  const board = encodeBoard(
    threshold,
    keys.map(s => addressEntityId(s.address)),
    weights,
  );
  await (await registry.commitBoard(board)).wait();
  const hash = ethers.keccak256(board);
  const nonce = (await registry.boardActionNonces(foundation)) + 1n;
  const vote = authorize(await registry.computeBoardProposalHash(foundation, hash, 0, nonce));
  await (await registry.proposeBoard(foundation, hash, 0, [vote])).wait();
  await networkHelpers.time.increase(DAY);
  await (await registry.activateBoard(foundation)).wait();
  expect((await registry.entities(foundation)).currentBoardHash).to.equal(hash);
  return (digest: string) =>
    buildClaimsHanko(
      digest,
      keys.slice(0, threshold).map(k => k.privateKey),
      keys.slice(threshold).map(k => addressEntityId(k.address)),
      [[foundation, keys.map((_, i) => (i + size - threshold) % size), weights, threshold]],
    );
}

describe('XLNC Foundation authority', function () {
  it('starts with the explicit solo validator and a 10M gas budget', async function () {
    const { gov, validator } = await setup();
    expect(await gov.getValidators()).to.deep.equal([validator.address]);
    expect(await gov.gasLimitAt(1)).to.equal(10_000_000n);
  });
  it('elects Boards 1/1, 3/4, 6/9 and changes the operating set only after a separate handover', async function () {
    const d = await setup();
    const { gov } = d;
    let old: Operator[] = [d];
    let authorize = sign;
    for (const size of [4, 9]) {
      const next = grow(old, size);
      authorize = await elect(d, size, authorize);
      expect(await gov.getValidators()).to.deep.equal(old.map(s => s.validator.address));
      const list = await queue(d, next, authorize);
      await expect(gov.activate(list, 1, [], [])).to.be.revertedWithCustomError(gov, 'BadWindow');
      const { after, votes, signatures } = await proofs(d, old, next);
      await expect(gov.activate(list, after, votes.slice(1), signatures)).to.be.revertedWithCustomError(
        gov,
        'BadApproval',
      );
      await expect(gov.activate(list, after, votes, signatures.slice(1))).to.be.revertedWithCustomError(
        gov,
        'BadApproval',
      );
      await expect(gov.activate(list, after, votes.slice(0, -1), signatures)).to.be.revertedWithCustomError(
        gov,
        'BadApproval',
      );
      if (votes.length > 1) {
        await expect(
          gov.activate(list, after, [votes[0], votes[0], ...votes.slice(2)], signatures),
        ).to.be.revertedWithCustomError(gov, 'BadApproval');
      }
      await expect(
        gov.activate(list, after, votes, [signatures[1], ...signatures.slice(1)]),
      ).to.be.revertedWithCustomError(gov, 'BadApproval');
      const receipt = await (await gov.activate(list, after, votes, signatures)).wait();
      expect(receipt!.gasUsed).to.be.lt(10_000_000n);
      expect(await gov.getValidators()).to.deep.equal(next.map(s => s.validator.address));
      await expect(gov.activate(list, after, votes, signatures)).to.be.revertedWithCustomError(gov, 'BadWindow');
      old = next;
    }
    const expiry = await time();
    const manifest = ethers.id('signed bundle');
    await (await gov.publish(manifest, expiry, authorize(await gov.publicationHash(manifest, expiry)))).wait();
    expect((await gov.release()).sequence).to.equal(1n);
    expect(await gov.setEpoch()).to.equal(2n);
  });

  it('requires the named operator to accept a rotated server even when the other three approve', async function () {
    const d = await setup();
    const old = grow([d], 4);
    const initial = await queue(d, old);
    const first = await proofs(d, [d], old);
    await d.gov.activate(initial, first.after, first.votes, first.signatures);

    const rotating = old[3];
    const next = grow(
      [...old.slice(0, 3), { operator: rotating.operator, validator: ethers.Wallet.createRandom() }],
      4,
    );
    const proposal = await queue(d, next);
    const { after, votes, signatures } = await proofs(d, old, next);
    const otherThree = votes.slice(0, 3);
    await expect(d.gov.activate(proposal, after, otherThree, signatures)).to.be.revertedWithCustomError(
      d.gov,
      'BadApproval',
    );
    expect(votes).to.have.length(4);
    await d.gov.activate(proposal, after, votes, signatures);
    expect(await d.gov.getValidators()).to.deep.equal(next.map(s => s.validator.address));
  });

  it('rejects an expiry too short for notice and the subsequent activation block', async function () {
    const d = await setup();
    const list = seats(grow([d], 4));
    const { gov } = d;
    const proposeIn = async (seconds: number) => {
      const start = (await networkHelpers.time.latest()) + 30;
      const expires = start + seconds;
      const signature = sign(await gov.proposalHash(list, expires));
      await networkHelpers.time.setNextBlockTimestamp(start);
      return gov.propose(list, expires, signature);
    };
    for (const seconds of [2 * DAY + 1, 3 * DAY - 1, 7 * DAY + 1]) {
      await expect(proposeIn(seconds)).to.be.revertedWithCustomError(gov, 'BadWindow');
      expect(await gov.proposalNonce()).to.equal(0n);
    }
    await (await proposeIn(3 * DAY)).wait();
    expect(await gov.proposalNonce()).to.equal(1n);
  });

  it('rejects empty, duplicate, crossed, undersized and wholesale replacements', async function () {
    const d = await setup();
    const good = seats(grow([d], 4));
    const expiry = await time();
    for (const list of [
      [],
      good.slice(0, 3),
      [...good, good[0]],
      seats(grow([], 4)),
      [{ ...good[0], operator: good[1].validator }, ...good.slice(1)],
      [{ ...good[0], operator: good[1].operator }, ...good.slice(1)],
    ]) {
      await expect(d.gov.propose(list, expiry, '0x')).to.be.revertedWithCustomError(d.gov, 'BadSet');
    }
    expect(await d.gov.proposalNonce()).to.equal(0n);
  });

  it('issues challenges only for a pending set and blocks at or after its notice boundary', async function () {
    const d = await setup();
    const { gov } = d;
    await queue(d, grow([d], 4));
    const { afterBlock } = await gov.pending();
    await networkHelpers.mine(Number(afterBlock) - (await networkHelpers.time.latestBlock()) + 1, { interval: 30 });
    // Both blocks are recent and finalized. Only the second belongs to the handover window.
    for (const server of [false, true]) {
      await expect(gov.challenge(afterBlock - 1n, server)).to.be.revertedWithCustomError(gov, 'BadWindow');
      expect(await gov.challenge(afterBlock, server)).not.to.equal(ethers.ZeroHash);
    }
    const expiry = await time();
    await (await gov.withdraw(expiry, sign(await gov.withdrawHash(expiry)))).wait();
    // The very same recent block no longer identifies a pending set.
    await expect(gov.challenge(afterBlock, false)).to.be.revertedWithCustomError(gov, 'BadWindow');
    await expect(gov.challenge(afterBlock, true)).to.be.revertedWithCustomError(gov, 'BadWindow');
  });

  it('rejects stale Boards, withdrawn sets and stale readiness receipts', async function () {
    const d = await setup();
    const next = grow([d], 4);
    const list = await queue(d, next);
    const { after, votes, signatures } = await proofs(d, [d], next);
    await networkHelpers.mine(32, { interval: 30 });
    await expect(d.gov.activate(list, after, votes, signatures)).to.be.revertedWithCustomError(d.gov, 'BadWindow');
    const expiry = await time();
    await d.gov.withdraw(expiry, sign(await d.gov.withdrawHash(expiry)));
    expect((await d.gov.pending()).digest).to.equal(ethers.ZeroHash);
    await queue(d, next);
    const fresh = await proofs(d, [d], next);
    await elect(d, 4);
    await expect(d.gov.activate(list, fresh.after, fresh.votes, fresh.signatures)).to.be.revertedWithCustomError(
      d.gov,
      'BadWindow',
    );
    expect(await d.gov.getValidators()).to.deep.equal([d.validator.address]);
  });

  it('only raises the next boundary by up to 5% after a valid Foundation vote', async function () {
    const { gov } = await setup();
    const expiry = await time();
    const h = 525_600;
    for (const [height, limit] of [
      [h - 1, 10_000_002],
      [h * 2, 10_000_002],
      [h, 10_500_002],
      [h, 10_000_001],
      [h, 9_000_000],
    ]) {
      await expect(gov.voteGasLimit(height, limit, expiry, '0x')).to.be.revertedWithCustomError(gov, 'BadLimit');
    }
    const sig = sign(await gov.gasVoteHash(h, 10_500_000, expiry));
    await expect(gov.voteGasLimit(h, 10_200_000, expiry, sig)).to.be.revertedWithCustomError(gov, 'BadVote');
    await gov.voteGasLimit(h, 10_500_000, expiry, sig);
    await expect(gov.voteGasLimit(h, 10_500_000, expiry, sig)).to.be.revertedWithCustomError(gov, 'BadLimit');
    expect(await gov.gasLimitAt(h - 1)).to.equal(10_000_000n);
    expect(await gov.gasLimitAt(h)).to.equal(10_500_000n);
    await networkHelpers.mine(h - (await networkHelpers.time.latestBlock()), { interval: 30 });
    const next = await time();
    await gov.voteGasLimit(2 * h, 11_025_000, next, sign(await gov.gasVoteHash(2 * h, 11_025_000, next)));
    expect(await gov.gasLimitAt(2 * h - 1)).to.equal(10_500_000n);
    expect(await gov.gasLimitAt(2 * h)).to.equal(11_025_000n);
  });

  it('pins a monotone publication, allows withdrawal and never reuses a signature', async function () {
    const { gov } = await setup();
    const expiry = await time();
    const hash = ethers.id('node and React');
    const sig = sign(await gov.publicationHash(hash, expiry));
    await expect(gov.publish(ethers.id('other'), expiry, sig)).to.be.revertedWithCustomError(gov, 'BadVote');
    const receipt = await (await gov.publish(hash, expiry, sig)).wait();
    const entry = await gov.release();
    expect(entry.manifestSha256).to.equal(hash);
    expect(entry.publishedHeight).to.equal(BigInt(receipt!.blockNumber));
    expect(entry.publishedAt).to.equal(BigInt(await networkHelpers.time.latest()));
    const withdrawal = sign(await gov.cancellationHash(expiry));
    await gov.cancel(expiry, withdrawal);
    expect((await gov.release()).cancelled).to.equal(true);
    await expect(gov.publish(hash, expiry, sig)).to.be.revertedWithCustomError(gov, 'BadVote');
    await gov.publish(hash, expiry, sign(await gov.publicationHash(hash, expiry)));
    expect((await gov.release()).sequence).to.equal(2n);
    await expect(gov.cancel(expiry, withdrawal)).to.be.revertedWithCustomError(gov, 'BadVote');
    expect((await gov.release()).cancelled).to.equal(false);
  });
});
