/** One-shot payments on the isolated XLNC devnet. No ledger credit is implied by this report. */
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { hexlify, isHexString, keccak256, randomBytes, toBeHex } from 'ethers';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { prepareSignedBatch } from '../../../core/hanko/batch';
import { createJAdapter } from '../../../core/jurisdiction/adapter';
import { computeAccountKey } from '../../../core/jurisdiction/adapter/events/contract-codec';
import {
  batchAddReserveToCollateral,
  batchAddReserveToReserve,
  initJBatch,
} from '../../../core/jurisdiction/machine/batch';
import { decodeInt512 } from '../../../core/protocol/crypto/abi-money';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { isRecord } from '../../../core/support/boundary-guards';
import { Depository__factory, ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { validatorProviders, verifyValidators } from '../deploy';
import { agreedBlock } from '../deployment-evidence';
import { verifyPrototypeFoundation } from '../foundation';
import { BLOCK_PERIOD_SECONDS, CHAIN_ID, GAS_LIMIT, RPC_PORTS, readGenesis, readLocalSigner } from '../network';
import { expectedRuntime, readVerifiedDeployment } from './tokens';

const FOUNDATION = toBeHex(1n, 32);
const USDC = 1;
const TOTAL = 1_000_000n;
const R2R = 100_000n;
const R2C = 200_000n;
const exclusive = { mode: 0o600, flag: 'wx' };
type Validators = ReturnType<typeof validatorProviders>;
type Stage = 'start' | 'r2r' | 'r2c';

export function participants(seed: string) {
  const id = (index: string) => generateLazyEntityId([deriveSignerAddressSync(seed, index)], 1n).toLowerCase();
  const custody = id('1');
  const hub = id('2');
  if (new Set([FOUNDATION, custody, hub]).size !== 3) throw new Error('XLNC_PAYMENT_PARTIES');
  return { custody, hub };
}

type Parties = ReturnType<typeof participants>;
type Balances = {
  backing: bigint;
  foundation: bigint;
  reserve: bigint;
  hub: bigint;
  collateral: bigint;
  ondelta: bigint;
};

export function assertPayment(stage: Stage, parties: Parties, actual: Balances) {
  const reserve = stage === 'start' ? 0n : R2R;
  const collateral = stage === 'r2c' ? R2C : 0n;
  if (
    actual.backing !== TOTAL ||
    actual.foundation !== TOTAL - reserve - collateral ||
    actual.reserve !== reserve ||
    actual.hub !== 0n ||
    actual.collateral !== collateral ||
    actual.ondelta !== (parties.custody < parties.hub ? collateral : 0n)
  )
    throw new Error(`XLNC_PAYMENT_BALANCES:${stage}`);
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, value.toString()]));
}

export async function verifyListing(root: string, providers: Validators) {
  const stack = await readVerifiedDeployment(root, providers);
  const raw = safeParse(await Bun.file(join(root, 'tokens.json')).text());
  if (
    !isRecord(raw) ||
    raw['network'] !== 'xlnc-local-devnet' ||
    raw['chainId'] !== CHAIN_ID ||
    raw['genesisHash'] !== stack.genesisHash ||
    raw['deployer'] !== stack.deployer ||
    raw['entityRegistry'] !== stack.contracts.entityRegistry ||
    raw['depository'] !== stack.contracts.depository ||
    raw['capitalAuthorized'] !== 0 ||
    !Array.isArray(raw['tokens'])
  )
    throw new Error('XLNC_PAYMENT_LISTING');
  const height = raw['height'];
  const token: unknown = raw['tokens'][0];
  if (
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height <= stack.height ||
    !isRecord(token) ||
    token['tokenId'] !== USDC ||
    token['symbol'] !== 'USDC' ||
    token['decimals'] !== 6 ||
    !isHexString(token['address'], 20) ||
    token['codeHash'] !== keccak256(expectedRuntime(6)) ||
    token['deposit'] !== TOTAL.toString() ||
    token['reserveBalance'] !== TOTAL.toString()
  )
    throw new Error('XLNC_PAYMENT_USDC');
  const block = await agreedBlock(providers, height);
  if (
    block.hash !== raw['hash'] ||
    block.stateRoot !== raw['stateRoot'] ||
    (await verifyValidators(providers, await readGenesis(root))) !== stack.genesisHash
  )
    throw new Error('XLNC_PAYMENT_WRONG_CHAIN');
  return { stack, usdc: token['address'], height };
}

async function run(root: string, validators: Validators) {
  createRequire(resolve('package.json'))('secp256k1/bindings');
  const { stack, usdc, height } = await verifyListing(root, validators);
  const { contracts, entityRegistryDeploymentBlock, genesisHash, deployer } = stack;
  const { depository, entityRegistry } = contracts;
  const signer = await readLocalSigner(root);
  if (signer.address !== deployer) throw new Error('XLNC_PAYMENT_DEPLOYER');
  const seed = hexlify(randomBytes(32));
  const parties = participants(seed);
  const { custody, hub } = parties;
  const key = computeAccountKey(custody, hub);
  const nodes = validators.map(provider => ({ provider, vault: Depository__factory.connect(depository, provider) }));
  async function balances(stage: Stage, blockTag: number, nonce: bigint) {
    const at = { blockTag };
    const records = await Promise.all(
      nodes.map(async ({ provider, vault }) => {
        const [token, backing, foundation, reserve, hubReserve, locked, actualNonce] = await Promise.all([
          vault._tokens(USDC, at),
          ERC20Mock__factory.connect(usdc, provider).balanceOf(depository, at),
          vault._reserves(FOUNDATION, USDC, at),
          vault._reserves(custody, USDC, at),
          vault._reserves(hub, USDC, at),
          vault._collaterals(key, USDC, at),
          vault.entityNonces(FOUNDATION, at),
        ]);
        if (
          token.contractAddress !== usdc ||
          token.tokenType !== 0n ||
          token.externalTokenId !== 0n ||
          actualNonce !== nonce ||
          (await provider.getCode(usdc, blockTag)) !== expectedRuntime(6)
        )
          throw new Error('XLNC_PAYMENT_REGISTRY');
        return assertPayment(stage, parties, {
          backing,
          foundation,
          reserve,
          hub: hubReserve,
          collateral: locked.collateral,
          ondelta: decodeInt512(locked.ondelta),
        });
      }),
    );
    return records[0];
  }
  const start = await validators[0].getBlockNumber();
  if (start < height) throw new Error('XLNC_PAYMENT_STALE');
  await agreedBlock(validators, start);
  await verifyPrototypeFoundation(validators[0], start, contracts, deployer, CHAIN_ID);
  const initial = await balances('start', start, 1n);
  const adapter = await createJAdapter({
    mode: 'rpc',
    chainId: CHAIN_ID,
    rpcUrl: `http://127.0.0.1:${RPC_PORTS[0]}`,
    privateKey: signer.privateKey,
    fromReplica: { chainId: CHAIN_ID, contracts, entityRegistryDeploymentBlock },
    txWaitTimeoutMs: 4 * BLOCK_PERIOD_SECONDS * 1000,
  });
  async function send(stage: 'r2r' | 'r2c') {
    const nonce = stage === 'r2r' ? 1n : 2n;
    const count = await validators[0].getTransactionCount(deployer, 'latest');
    await Promise.all(
      nodes.map(async ({ provider, vault }) => {
        if (
          (await vault.entityNonces(FOUNDATION)) !== nonce ||
          (await provider.getTransactionCount(deployer, 'latest')) !== count ||
          (await provider.getTransactionCount(deployer, 'pending')) !== count
        )
          throw new Error('XLNC_PAYMENT_NONCE');
      }),
    );
    const state = initJBatch();
    if (stage === 'r2r') batchAddReserveToReserve(state, custody, USDC, R2R);
    else batchAddReserveToCollateral(state, custody, hub, USDC, R2C);
    const { encodedBatch, hankoData, nextNonce, batchHash } = prepareSignedBatch(
      state.batch,
      FOUNDATION,
      signer.privateKey,
      BigInt(CHAIN_ID),
      depository,
      nonce,
    );
    const { txHash, blockNumber } = await adapter.processBatch(FOUNDATION, encodedBatch, hankoData, nextNonce);
    const block = await agreedBlock(validators, blockNumber);
    const indices = await Promise.all(
      nodes.map(async ({ provider, vault }) => {
        const receipt = await provider.getTransactionReceipt(txHash);
        if (
          !receipt ||
          receipt.status !== 1 ||
          receipt.from !== deployer ||
          receipt.to !== depository ||
          receipt.blockNumber !== blockNumber ||
          receipt.blockHash !== block.hash ||
          receipt.hash !== txHash ||
          receipt.gasUsed <= 0n ||
          receipt.gasUsed > BigInt(GAS_LIMIT)
        )
          throw new Error('XLNC_PAYMENT_RECEIPT');
        const topic = vault.interface.getEvent('HankoBatchProcessed').topicHash;
        const events = receipt.logs.filter(log => log.address === depository && log.topics[0] === topic);
        const event = events[0];
        if (
          events.length !== 1 ||
          !event ||
          event.topics.length !== 3 ||
          event.topics[1] !== FOUNDATION ||
          event.topics[2] !== batchHash ||
          event.data !== toBeHex(nextNonce, 32)
        )
          throw new Error('XLNC_PAYMENT_HANKO');
        return {
          transactionIndex: receipt.index,
          receiptLogIndex: receipt.logs.indexOf(event),
          gasUsed: Number(receipt.gasUsed),
        };
      }),
    );
    if (new Set(indices.map(value => safeStringify(value))).size !== 1)
      throw new Error('XLNC_PAYMENT_RECEIPT_MISMATCH');
    const after = await balances(stage, blockNumber, nextNonce);
    console.log(`XLNC_PAYMENT_VERIFIED:${stage}:${txHash}:${blockNumber}`);
    return {
      stage,
      txHash,
      blockNumber,
      ...block,
      ...indices[0],
      encodedBatch,
      batchHash,
      nonce: Number(nextNonce),
      after,
    };
  }
  try {
    // A partial run must never automatically repeat either transfer. This local seed also serves as the start marker.
    await writeFile(join(root, 'reserve-observer.seed'), seed, exclusive);
    const r2r = await send('r2r');
    await writeFile(join(root, 'reserve-r2r.json'), safeStringify(r2r, 2), exclusive);
    const r2c = await send('r2c');
    const report = {
      network: 'xlnc-local-devnet',
      chainId: CHAIN_ID,
      genesisHash,
      depository,
      entityRegistry,
      usdc,
      deployer,
      issuer: FOUNDATION,
      ...parties,
      initial,
      r2r,
      r2c,
      validators: stack.validators,
      capitalAuthorized: 0,
    };
    const output = join(root, 'reserve-payments.json');
    await writeFile(output, safeStringify(report, 2), exclusive);
    console.log(`XLNC_RESERVE_PAYMENTS_VERIFIED:${output}`);
  } finally {
    await adapter.close();
    await adapter.provider.destroy();
  }
}

if (import.meta.main) {
  const root = Bun.argv[2];
  if (Bun.argv.length !== 3 || !root) throw new Error('Usage: bun --no-env-file tools/xlnc/reserve-payments/reserve-payments.ts <dir>');
  const providers = validatorProviders();
  try {
    await run(resolve(root), providers);
  } finally {
    await Promise.all(providers.map(provider => provider.destroy()));
  }
}
