import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  computeAddress,
  decodeRlp,
  encodeRlp,
  getAddress,
  isHexString,
  toBeHex,
  Wallet,
  ZeroAddress,
  ZeroHash,
} from 'ethers';
import {
  XLNC_CHAIN_ID as CHAIN_ID,
  XLNC_GAS_LIMIT as GAS_LIMIT,
  XLNC_RPC_PORTS as RPC_PORTS,
} from '../../core/jurisdiction/adapter/chain-ids';
import { isRecord } from '../../core/support/boundary-guards';
import { safeParse, safeStringify } from '../../core/protocol/serialization';

export { CHAIN_ID, GAS_LIMIT, RPC_PORTS };
export const VALIDATOR_INDEXES = [0, 1, 2, 3] as const;
export type ValidatorIndex = (typeof VALIDATOR_INDEXES)[number];
export const OBSERVER = 4;
type NodeIndex = ValidatorIndex | typeof OBSERVER;
export const VALIDATOR_COUNT = VALIDATOR_INDEXES.length;
export const QUORUM = Math.ceil((2 * VALIDATOR_COUNT) / 3);
export const P2P_PORTS = [29451, 29452, 29453, 29454, 29455] as const;
export const BLOCK_PERIOD_SECONDS = 30;
export const BESU_VERSION = 'besu/v25.9.0/';
// Built from the two verified archives in ops/xlnc/client/build.sh. A stock Besu banner is identical.
export const QBFT_MODULE_SHA256 = 'd572208c11d6a353670a8f048002e26f8b6c930f5f06c8ca749119a6aca36c20';
// EIP-1559 as on Ethereum: the base fee holds when a block uses GAS_TARGET and moves by at most 1/8 per block.
export const GAS_TARGET = GAS_LIMIT / 2;
const BASE_FEE_CHANGE_DENOMINATOR = 8n;
const GENESIS_BASE_FEE = 1_000_000_000;
// Operator policy, not consensus: a validator only includes transactions that tip its block at least this much.
export const MIN_PRIORITY_FEE = 1_000_000_000;

/** The only base fee the client accepts for the child of a block with this fee and gas use. */
export function nextBaseFee(parentBaseFee: bigint, parentGasUsed: number, parentGasLimit: number = GAS_LIMIT): bigint {
  if (
    parentBaseFee < 0n || !Number.isSafeInteger(parentGasLimit) || parentGasLimit < GAS_LIMIT ||
    parentGasLimit % 2 !== 0 || !Number.isSafeInteger(parentGasUsed) || parentGasUsed < 0 || parentGasUsed > parentGasLimit
  )
    throw new Error('XLNC_BASE_FEE_PARENT_INVALID');
  const target = BigInt(parentGasLimit / 2);
  const used = BigInt(parentGasUsed);
  if (used === target) return parentBaseFee;
  const step = (delta: bigint) => (parentBaseFee * delta) / target / BASE_FEE_CHANGE_DENOMINATOR;
  if (used < target) return parentBaseFee - step(target - used);
  const rise = step(used - target);
  return parentBaseFee + (rise > 1n ? rise : 1n);
}
export const GENESIS_BALANCE = 10n ** 24n;
export const REQUEST_TIMEOUT_SECONDS = 2 * BLOCK_PERIOD_SECONDS;
export type Profile = 'devnet' | 'smoke';

export function generatorConfig(deployer: string, profile: Profile) {
  const blockperiodseconds = profile === 'smoke' ? 1 : BLOCK_PERIOD_SECONDS;
  return {
    genesis: {
      config: {
        chainId: CHAIN_ID,
        londonBlock: 0,
        shanghaiTime: 0,
        cancunTime: 0,
        blobSchedule: { cancun: { target: 0, max: 0, baseFeeUpdateFraction: 3338477 } },
        qbft: { blockperiodseconds, epochlength: 30000, requesttimeoutseconds: 2 * blockperiodseconds },
      },
      nonce: '0x0',
      timestamp: '0x0',
      gasLimit: toBeHex(GAS_LIMIT),
      difficulty: '0x1',
      baseFeePerGas: toBeHex(GENESIS_BASE_FEE),
      mixHash: '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365',
      coinbase: ZeroAddress,
      alloc: { [deployer.slice(2)]: { balance: toBeHex(GENESIS_BALANCE) } },
    },
    blockchain: { nodes: { generate: true, count: VALIDATOR_COUNT } },
  };
}

export function validateGenesis(value: unknown, profile: Profile) {
  if (!isRecord(value) || !isRecord(value['alloc']) || !isHexString(value['extraData']))
    throw new Error('XLNC_INVALID_GENESIS');
  const [key] = Object.keys(value['alloc']);
  if (!key) throw new Error('XLNC_GENESIS_DEPLOYER_MISSING');
  const deployer = getAddress('0x' + key);
  const extraData = value['extraData'];
  const expected = { ...generatorConfig(deployer, profile).genesis, extraData };
  if (safeStringify(value) !== safeStringify(expected)) throw new Error('XLNC_GENESIS_PROFILE_MISMATCH');
  const rlp = decodeRlp(extraData);
  if (!Array.isArray(rlp) || !Array.isArray(rlp[1])) throw new Error('XLNC_GENESIS_QBFT_INVALID');
  const validators = rlp[1].map(address => {
    if (!isHexString(address, 20) || address === ZeroAddress) throw new Error('XLNC_GENESIS_VALIDATOR_INVALID');
    return address.toLowerCase();
  });
  if (
    validators.length !== VALIDATOR_COUNT ||
    new Set([...validators, deployer.toLowerCase()]).size !== VALIDATOR_COUNT + 1 ||
    encodeRlp([ZeroHash, validators, [], '0x', []]) !== extraData
  )
    throw new Error('XLNC_GENESIS_VALIDATOR_SET');
  return { validators, deployer, extraData };
}

const networkIdentity = (genesis: string) =>
  [QBFT_MODULE_SHA256, createHash('sha256').update(genesis).digest('hex')].join(' ');

export async function readGenesis(root: string, profile: Profile = 'devnet') {
  const raw = await Bun.file(join(root, 'network/genesis.json')).text();
  const expected = await Bun.file(join(root, 'network/identity')).text();
  if (expected !== networkIdentity(raw)) throw new Error('XLNC_NETWORK_IDENTITY_MISMATCH');
  return validateGenesis(safeParse(raw), profile);
}

export async function readLocalSigner(root: string) {
  const path = join(root, 'wallet.key');
  const stat = await lstat(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('XLNC_PRIVATE_LOCAL_SIGNER_REQUIRED');
  const key = (await Bun.file(path).text()).trim();
  if (!isHexString(key, 32)) throw new Error('XLNC_INVALID_SIGNER');
  return new Wallet(key);
}

export async function localRpc(port: number, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ id: 1, jsonrpc: '2.0', method, params }),
    redirect: 'error',
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error(`XLNC_HTTP_${port}_${response.status}`);
  const body: unknown = await response.json();
  if (!isRecord(body) || body['id'] !== 1 || body['jsonrpc'] !== '2.0' || !('result' in body) || 'error' in body)
    throw new Error(`XLNC_RPC_${method}_${port}`);
  return body['result'];
}

const nodeDir = (root: string, index: NodeIndex) =>
  join(root, index === OBSERVER ? 'observer' : `validator-${index + 1}`);

export function fullNodeArgs(root: string, index: NodeIndex): string[] {
  const data = nodeDir(root, index);
  return [
    `--data-path=${data}`,
    `--node-private-key-file=${join(data, 'key')}`,
    `--genesis-file=${join(root, 'network/genesis.json')}`,
    `--target-gas-limit=${GAS_LIMIT}`,
    '--sync-mode=FULL',
    '--sync-min-peers=1',
    '--data-storage-format=FOREST',
    '--discovery-enabled=false',
    '--permissions-nodes-config-file-enabled',
    '--p2p-host=127.0.0.1',
    `--p2p-port=${P2P_PORTS[index]}`,
    '--rpc-http-enabled',
    '--rpc-http-host=127.0.0.1',
    `--rpc-http-port=${RPC_PORTS[index]}`,
    '--rpc-http-api=ETH,NET,WEB3,ADMIN,QBFT',
    '--host-allowlist=localhost,127.0.0.1',
    '--min-gas-price=0',
    `--min-priority-fee=${MIN_PRIORITY_FEE}`,
    '--logging=INFO',
  ];
}

async function runBesu(besu: string, args: string[], signal?: AbortSignal): Promise<string> {
  const child = Bun.spawn([besu, ...args], { stdout: 'pipe', stderr: 'pipe', ...(signal ? { signal } : {}) });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`XLNC_BESU_COMMAND:${code}:${stdout}:${stderr}`);
  return stdout.trim();
}

export function assertBesuVersion(besu: string, signal?: AbortSignal): Promise<string> {
  return checkBesuModule(besu, QBFT_MODULE_SHA256, signal);
}

export function assertContractBesu(besu: string): Promise<string> {
  return checkBesuModule(besu, '2af077750e775d98a32fe6a5e0b830b5212c1f9b1344de5e31a5a56022af464f');
}

async function checkBesuModule(besu: string, expected: string, signal?: AbortSignal): Promise<string> {
  const lib = join(dirname(await realpath(besu)), '../lib');
  const jar = 'besu-consensus-qbft-25.9.0.jar';
  const modules = (await readdir(lib)).filter(name => /^besu-consensus-qbft-[0-9].*\.jar$/.test(name));
  if (
    modules.length !== 1 ||
    modules[0] !== jar ||
    createHash('sha256')
      .update(new Uint8Array(await Bun.file(join(lib, jar)).arrayBuffer()))
      .digest('hex') !== expected
  )
    throw new Error('XLNC_QBFT_BUILD_REQUIRED');
  const version = await runBesu(besu, ['--version'], signal);
  if (!version.startsWith(BESU_VERSION)) throw new Error(`XLNC_CLIENT_VERSION:${version}`);
  return version;
}

async function installValidator(root: string, address: string, index: ValidatorIndex): Promise<string> {
  const from = join(root, 'network/keys', address);
  const pub = (await Bun.file(join(from, 'key.pub')).text()).trim().replace(/^0x/, '');
  if (!/^[a-f0-9]{128}$/i.test(pub) || computeAddress(`0x04${pub}`).toLowerCase() !== address.toLowerCase()) {
    throw new Error(`XLNC_VALIDATOR_IDENTITY_MISMATCH:${index}`);
  }
  const data = nodeDir(root, index);
  await mkdir(data, { mode: 0o700 });
  await rename(join(from, 'key'), join(data, 'key'));
  await chmod(join(data, 'key'), 0o600);
  return `enode://${pub}@127.0.0.1:${P2P_PORTS[index]}`;
}

const writeNew = (path: string, text: string) => writeFile(path, text, { mode: 0o600, flag: 'wx' });

async function configurePeers(root: string, profile: Profile) {
  const addresses = (await readdir(join(root, 'network/keys'))).sort();
  if (addresses.length !== VALIDATOR_COUNT) throw new Error('XLNC_REQUIRES_FOUR_VALIDATOR_KEYS');
  const enodes: string[] = [];
  const indexes: NodeIndex[] = [...VALIDATOR_INDEXES];
  for (const i of VALIDATOR_INDEXES) {
    const address = addresses[i];
    if (!address) throw new Error('XLNC_MISSING_VALIDATOR');
    enodes.push(await installValidator(root, address, i));
  }
  if (profile === 'devnet') {
    const observer = Wallet.createRandom();
    const dir = nodeDir(root, OBSERVER);
    await mkdir(dir, { mode: 0o700 });
    await writeNew(join(dir, 'key'), observer.privateKey);
    enodes.push(`enode://${observer.signingKey.publicKey.slice(4)}@127.0.0.1:${P2P_PORTS[OBSERVER]}`);
    indexes.push(OBSERVER);
  }
  for (const i of indexes) {
    const data = nodeDir(root, i);
    const peers = enodes.filter((_, j) => j !== i && j !== OBSERVER);
    const enode = enodes[i];
    if (!enode) throw new Error('XLNC_MISSING_ENODE');
    await writeNew(join(data, 'enode.txt'), enode);
    await writeNew(join(data, 'static-nodes.json'), safeStringify(peers));
    await writeNew(join(data, 'permissions_config.toml'), `nodes-allowlist=${safeStringify(enodes)}\n`);
  }
  return addresses;
}

export async function initializeNetwork(root: string, besu: string, profile: Profile) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory() || (await readdir(root)).length) {
    throw new Error('XLNC_REQUIRES_FRESH_OUTPUT_DIRECTORY');
  }
  await chmod(root, 0o700);
  const clientVersion = await assertBesuVersion(besu);
  const wallet = Wallet.createRandom();
  const config = generatorConfig(wallet.address, profile);
  await writeNew(join(root, 'wallet.key'), wallet.privateKey);
  await writeNew(join(root, 'generator.json'), safeStringify(config));
  await runBesu(besu, [
    'operator',
    'generate-blockchain-config',
    `--config-file=${join(root, 'generator.json')}`,
    `--to=${join(root, 'network')}`,
    '--private-key-file-name=key',
  ]);
  const raw = await Bun.file(join(root, 'network/genesis.json')).text();
  const genesis = validateGenesis(safeParse(raw), profile);
  await writeNew(join(root, 'network/identity'), networkIdentity(raw));
  const validators = await configurePeers(root, profile);
  if (
    wallet.address !== genesis.deployer ||
    validators.some(address => !genesis.validators.includes(address.toLowerCase()))
  )
    throw new Error('XLNC_GENESIS_IDENTITY_MISMATCH');
  return { clientVersion, wallet, validators, qbft: config.genesis.config.qbft };
}
