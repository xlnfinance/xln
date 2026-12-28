#!/usr/bin/env bun
/** Disposable loopback lab. No supplied keys, public RPC, existing datadir or spendable assets. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { decodeRlp, encodeRlp, getCreateAddress, keccak256, toQuantity, Wallet, ZeroHash } from 'ethers';
import { encodeSingleSignerFoundationBoardPayload } from '../../../core/hanko/onchain-domain';
import { safeStringify } from '../../../core/protocol/serialization';
import {
  EntityRegistry__factory,
  EntityRegistryOps__factory,
  HankoVerifier__factory,
  XLNCGovernance__factory,
} from '../../../jurisdictions/typechain-types';
import {
  assertContractBesu,
  CHAIN_ID,
  GAS_LIMIT,
  GENESIS_BALANCE,
  generatorConfig,
  localRpc,
  MIN_PRIORITY_FEE,
  p2pPort,
  RPC_PORTS,
  XLNC,
  XLNC_SMOKE,
} from '../network';
import { fields, requireFact } from '../sync/catch-up-proof';
import { localNodes } from '../sync/local-nodes';

const rpc = (method: string, params: unknown[] = []) => localRpc(RPC_PORTS[0], method, params);
const createFile = (path: string, text: string) => writeFile(path, text, { flag: 'wx', mode: 0o600 });

async function solo(besu: string, root: string, profile: 'devnet' | 'smoke') {
  await assertContractBesu(besu);
  const founder = Wallet.createRandom();
  const validator = Wallet.createRandom();
  const operator = Wallet.createRandom();
  const create = (nonce: number) => getCreateAddress({ from: founder.address, nonce });
  const governance = create(3);
  const transition = profile === 'devnet' ? 4 : 15;
  const network = { ...(profile === 'devnet' ? XLNC : XLNC_SMOKE), validators: 1 };
  const base = generatorConfig(founder.address, network).genesis;
  const validators = [validator.address.toLowerCase()];
  const genesis = {
    ...base,
    config: {
      ...base.config,
      transitions: {
        qbft: [
          { block: transition, validatorselectionmode: 'contract', validatorcontractaddress: governance.toLowerCase() },
        ],
      },
    },
    extraData: encodeRlp([ZeroHash, validators, [], '0x', []]),
  };
  const data = join(root, 'validator-1');
  const enode = 'enode://' + validator.signingKey.publicKey.slice(4) + '@127.0.0.1:' + p2pPort(network, 0);
  await mkdir(root, { mode: 0o700 });
  await mkdir(join(root, 'network'), { mode: 0o700 });
  await mkdir(data, { mode: 0o700 });
  await createFile(join(root, 'network', 'genesis.json'), safeStringify(genesis));
  await createFile(join(data, 'key'), validator.privateKey.slice(2));
  await createFile(join(data, 'static-nodes.json'), '[]');
  await createFile(join(data, 'permissions_config.toml'), 'nodes-allowlist=' + safeStringify([enode]) + '\n');

  const registry = new EntityRegistry__factory({
    'project/solidity/HankoVerifier.sol:HankoVerifier': create(0),
    'project/solidity/EntityRegistryOps.sol:EntityRegistryOps': create(1),
  });
  const authority = new XLNCGovernance__factory();
  const payload = encodeSingleSignerFoundationBoardPayload(founder.address);
  const init = [
    HankoVerifier__factory.bytecode,
    EntityRegistryOps__factory.bytecode,
    (await registry.getDeployTransaction(founder.address, payload)).data,
    (await authority.getDeployTransaction(create(2), operator.address, validator.address)).data,
  ];
  const nodes = localNodes(root, besu, network);
  try {
    await nodes.start(0);
    await nodes.waitForRpc(0, 20000);
    requireFact(fields(await rpc('admin_nodeInfo'))['id'] === validator.signingKey.publicKey.slice(4), 'SOLO_ID');
    requireFact(
      (await rpc('eth_getBalance', [founder.address, 'latest'])) === toQuantity(GENESIS_BALANCE),
      'SOLO_GENESIS',
    );
    const hashes: string[] = [];
    for (const [nonce, data] of init.entries()) {
      const raw = await founder.signTransaction({
        chainId: CHAIN_ID,
        type: 2,
        nonce,
        data,
        gasLimit: nonce === 1 || nonce === 2 ? 7_000_000 : 2_800_000,
        maxPriorityFeePerGas: MIN_PRIORITY_FEE,
        maxFeePerGas: MIN_PRIORITY_FEE * 4,
      });
      const hash = keccak256(raw);
      requireFact((await rpc('eth_sendRawTransaction', [raw])) === hash, 'SOLO_TX');
      hashes.push(hash);
    }
    for (const [nonce, hash] of hashes.entries()) {
      await nodes.waitFor(
        async () => {
          const receipt = await rpc('eth_getTransactionReceipt', [hash]);
          if (receipt === null) return false;
          const r = fields(receipt);
          requireFact(
            r['status'] === '0x1' &&
              r['contractAddress'] === create(nonce).toLowerCase() &&
              Number(r['blockNumber']) < transition,
            'SOLO_DEPLOY_' + nonce,
          );
          return true;
        },
        'deploy-' + nonce,
        36000,
      );
    }
    await nodes.waitFor(async () => Number(await rpc('eth_blockNumber')) >= transition + 1, 'contract-headers', 128000);
    let lastTime = 0;
    for (const height of [transition - 1, transition, transition + 1]) {
      const tag = toQuantity(height);
      const block = fields(await rpc('eth_getBlockByNumber', [tag, false]));
      requireFact(block['gasLimit'] === toQuantity(GAS_LIMIT) && typeof block['extraData'] === 'string', 'SOLO_HEADER');
      const timestamp = Number(block['timestamp']);
      requireFact(
        Number.isSafeInteger(timestamp) && timestamp >= lastTime + base.config.qbft.blockperiodseconds,
        'SOLO_CADENCE',
      );
      lastTime = timestamp;
      const extra = decodeRlp(block['extraData']);
      requireFact(
        Array.isArray(extra) &&
          Array.isArray(extra[1]) &&
          extra[1].length === (height < transition ? 1 : 0) &&
          Array.isArray(extra[2]) &&
          extra[2].length === 0,
        'SOLO_MODE_' + height,
      );
      const active = await rpc('qbft_getValidatorsByBlockNumber', [tag]);
      requireFact(Array.isArray(active) && active.length === 1 && active[0] === validators[0], 'SOLO_ACTIVE');
      const input = authority.interface.encodeFunctionData('gasLimitAt', [height]);
      const output = await rpc('eth_call', [{ to: governance, data: input }, tag]);
      requireFact(
        typeof output === 'string' &&
          authority.interface.decodeFunctionResult('gasLimitAt', output)[0] === BigInt(GAS_LIMIT),
        'SOLO_LIMIT',
      );
    }
    console.log(
      safeStringify({ profile, transition, governance, validators, gasLimit: GAS_LIMIT, lastVerified: transition + 1 }),
    );
  } finally {
    await nodes.shutdown();
  }
}

if (import.meta.main) {
  const [besu, root, profile = 'devnet'] = process.argv.slice(2);
  requireFact(
    besu && root && (profile === 'devnet' || profile === 'smoke') && process.argv.length <= 5,
    'USAGE:solo.ts BESU NEW_DIR [devnet|smoke]',
  );
  await solo(resolve(besu), resolve(root), profile);
}
