import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JsonRpcProvider, Wallet, hexlify, parseEther, randomBytes } from 'ethers';
import { deployFixtureChain } from '../../../../core/__tests__/market/startup/usdc-session/chain';
import { freePort } from '../../../../core/__tests__/market/startup/usdc-session/fixture';
import { generateLazyEntityId } from '../../../../core/entity/factory';
import type { JAdapter } from '../../../../core/jurisdiction/adapter';
import {
  buildExternalTokenToReserveBatch,
  computeAccountKey,
} from '../../../../core/jurisdiction/adapter/events/contract-codec';
import { createEmptyBatch } from '../../../../core/jurisdiction/machine/batch';
import { decodeInt512 } from '../../../../core/protocol/crypto/abi-money';
import { Depository__factory, ERC20Mock__factory } from '../../../../jurisdictions/typechain-types';
import { inheritedStandLock } from '../../../../tools/stand-lock';
import { amount, batchWire, expiredRoute, legProof, signedWire, sourceWithdrawal, type RefundLeg } from './proofs';

type Role = RefundLeg['leg'];
type LegProof = Awaited<ReturnType<typeof legProof>>;
const wallet = () => new Wallet(hexlify(randomBytes(32)));
const id = (key: Wallet, weight: bigint) => generateLazyEntityId([{ name: key.address.toLowerCase(), weight }], weight);
const contract = (leg: RefundLeg) => Depository__factory.connect(leg.depository, leg.provider);
const accountKey = (leg: RefundLeg) => computeAccountKey(leg.entity, leg.hub);

function localIdentities() {
  // Keep the rejection sampler bounded even when a random Entity id is near 2^256.
  for (let attempt = 0; attempt < 64; attempt++) {
    const user = wallet(),
      source = wallet(),
      target = wallet();
    if (id(user, 1n) < id(source, 1n) && id(user, 2n) < id(target, 1n)) return { user, source, target };
  }
  throw new Error('LOCAL_LEFT_ENTITY_PAIR_UNAVAILABLE');
}

function localNodes() {
  const children: Bun.Subprocess[] = [];
  const adapters: JAdapter[] = [];
  const providers: JsonRpcProvider[] = [];
  async function deploy(role: Role, user: Wallet, key: Wallet): Promise<RefundLeg> {
    const port = await freePort();
    const index = role === 'source' ? 0 : 1;
    const chainId = index === 0 ? 11155111 : 421614;
    const rpc = 'http://127.0.0.1:' + port;
    const node = Bun.spawn(
      [
        'anvil',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--chain-id',
        String(chainId),
        '--block-base-fee-per-gas',
        '1',
        '--block-gas-limit',
        '60000000',
        '--silent',
      ],
      { env: { PATH: process.env['PATH'] }, stdout: 'ignore', stderr: 'inherit' },
    );
    children.push(node);
    const hub = id(key, 1n);
    const chain = await deployFixtureChain(index, rpc, hub, adapters);
    assert.equal(node.exitCode, null);
    const provider = new JsonRpcProvider(rpc, chainId, { cacheTimeout: -1, batchMaxCount: 1 });
    providers.push(provider);
    assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
    assert.equal(Number(await provider.send('eth_chainId', [])), chainId);
    return {
      leg: role,
      chainId,
      provider,
      name: index === 0 ? 'Ethereum Sepolia' : 'Arbitrum Sepolia',
      entity: id(user, index === 0 ? 1n : 2n),
      signerId: user.address.toLowerCase(),
      hub,
      hubSignerId: key.address.toLowerCase(),
      token: chain.tokens.USDC.address.toLowerCase(),
      verifier: chain.contracts.entityProvider.toLowerCase(),
      depository: chain.contracts.depository.toLowerCase(),
      transformer: chain.contracts.deltaTransformer.toLowerCase(),
    };
  }
  async function close() {
    try {
      for (const provider of providers) provider.destroy();
      for (const adapter of adapters) await adapter.close();
    } finally {
      for (const node of children) if (node.exitCode === null) node.kill();
      await Promise.all(children.map(node => node.exited));
    }
  }
  return { deploy, close };
}

async function fund(leg: RefundLeg) {
  // Only the two fresh loopback nodes above have this Anvil genesis account.
  const genesis = Wallet.fromPhrase('test test test test test test test test test test test junk', leg.provider);
  const fees = { maxFeePerGas: 23_000_000n, maxPriorityFeePerGas: 100n };
  const tx = await genesis.sendTransaction({ to: leg.signerId, value: parseEther('0.01'), ...fees });
  assert.equal((await tx.wait())?.status, 1);
  if (leg.leg === 'source') {
    const token = ERC20Mock__factory.connect(leg.token, genesis);
    assert.equal((await (await token.transfer(leg.signerId, amount, fees)).wait())?.status, 1);
  }
}

async function mine(leg: RefundLeg, tx: { raw: string; hash: string }) {
  const hash = await leg.provider.send('eth_sendRawTransaction', [tx.raw]);
  assert.equal(hash, tx.hash);
  const receipt = await leg.provider.getTransactionReceipt(hash);
  assert(receipt && receipt.status === 1 && receipt.from.toLowerCase() === leg.signerId);
  return hash;
}

async function prefix(user: Wallet, source: RefundLeg) {
  const approve = ERC20Mock__factory.createInterface().encodeFunctionData('approve', [source.depository, amount]);
  const approval = await signedWire(source, user, source.token, approve, 0, 100_000n);
  const e2r = buildExternalTokenToReserveBatch({
    entityId: source.entity,
    tokenAddress: source.token,
    internalTokenId: 1,
    amount,
  });
  const deposit = await batchWire(source, user, 'e2r', e2r, 1, 1n);
  const r2c = createEmptyBatch();
  r2c.reserveToCollateral.push({ tokenId: 1, receivingEntity: source.entity, pairs: [{ entity: source.hub, amount }] });
  const collateral = await batchWire(source, user, 'r2c', r2c, 2, 2n);
  const approvalHash = await mine(source, approval);
  const depositHash = await mine(source, deposit);
  const collateralHash = await mine(source, collateral);
  return { approvalHash, depositHash, collateralHash, approval, deposit, collateral };
}

async function checkPrefix(leg: RefundLeg) {
  const source = leg.leg === 'source';
  const stack = contract(leg);
  const collateral = await stack._collaterals(accountKey(leg), 1);
  assert.equal(collateral.collateral, source ? amount : 0n);
  assert.equal(decodeInt512(collateral.ondelta), source ? amount : 0n);
  assert.equal(await stack._reserves(leg.entity, 1), 0n);
  assert.equal(await stack.entityNonces(leg.entity), source ? 2n : 0n);
  assert.equal(await leg.provider.getTransactionCount(leg.signerId, 'pending'), source ? 3 : 0);
  assert.equal(await ERC20Mock__factory.connect(leg.token, leg.provider).balanceOf(leg.signerId), 0n);
  const tip = await leg.provider.getBlock('latest');
  assert(tip);
  return tip.timestamp;
}

async function advanceLeg(leg: RefundLeg, proof: LegProof) {
  const live = await contract(leg)._accounts(accountKey(leg));
  assert.equal(live.disputeInitialProofbodyHash, proof.proofBodyHash);
  assert.equal(live.nonce, BigInt(proof.proofNonce));
  assert.equal(live.disputeStartedByLeft, true);
  assert.equal(live.disputeInitialProposerIsLeft, false);
  assert.equal(live.disputeCounterNonce, 0n);
  const timeout = Number(live.disputeTimeout);
  assert.equal(timeout, Number(live.disputeStartTimestamp) + proof.leftResponseSeconds + proof.rightResponseSeconds);
  assert(proof.deadline < Number(live.disputeStartTimestamp));
  await leg.provider.send('evm_setNextBlockTimestamp', [timeout + 1]);
  await leg.provider.send('evm_mine', []);
  assert.equal((await leg.provider.getBlock('latest'))?.timestamp, timeout + 1);
  return timeout;
}

export async function createRefundFixture() {
  assert(inheritedStandLock(), 'Run local recovery under stand:run');
  const local = localNodes();
  try {
    const keys = localIdentities();
    const { user } = keys;
    const owner = user.address.toLowerCase(),
      runId = randomUUID(),
      runtimeId = wallet().address.toLowerCase();
    const source = await local.deploy('source', user, keys.source);
    const target = await local.deploy('target', user, keys.target);
    await Promise.all([fund(source), fund(target)]);
    const prior = await prefix(user, source);
    const epoch = Math.min(await checkPrefix(source), await checkPrefix(target));
    const route = expiredRoute(source, target, runId, epoch);
    const proofs = {
      source: await legProof(source, keys.source, route),
      target: await legProof(target, keys.target, route),
    };
    const operations = await Promise.all([
      batchWire(source, user, 'start', proofs.source.start, 3, 3n),
      batchWire(target, user, 'start', proofs.target.start, 0, 1n),
      batchWire(source, user, 'finalize', proofs.source.finalize, 4, 4n),
      batchWire(target, user, 'finalize', proofs.target.finalize, 1, 2n),
      batchWire(source, user, 'r2e', sourceWithdrawal(owner), 5, 5n),
    ]);
    const advance = async () => ({
      source: await advanceLeg(source, proofs.source),
      target: await advanceLeg(target, proofs.target),
    });
    return {
      owner,
      runId,
      runtimeId,
      source,
      target,
      epoch,
      route,
      proofs,
      prefix: prior,
      operations,
      advance,
      close: local.close,
    };
  } catch (error) {
    await local.close();
    throw error;
  }
}
