import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
export const OBSERVER = 'observer';
type Node = number | typeof OBSERVER;
export const VALIDATOR_COUNT = VALIDATOR_INDEXES.length;
export const QUORUM = Math.ceil((2 * VALIDATOR_COUNT) / 3);
const P2P_OFFSET = 10_000;
export const BLOCK_PERIOD_SECONDS = 30;

/** What differs between two networks of the XLNC kind. The client, the gas rules and the contracts are the same. */
export type Network = Readonly<{
  name: string;
  chainId: number;
  /** Authorities in the genesis. Later ones join by vote. */
  validators: number;
  blockPeriodSeconds: number;
  /** Validator 1. The next nodes follow; their peer ports are P2P_OFFSET higher. */
  rpcPort: number;
  /** Only a fresh native devnet can use BONSAI and serve snapshots. */
  nativeDevnet?: true;
}>;
export const XLNC: Network = {
  name: 'xlnc-local-devnet',
  chainId: CHAIN_ID,
  validators: VALIDATOR_COUNT,
  blockPeriodSeconds: BLOCK_PERIOD_SECONDS,
  rpcPort: RPC_PORTS[0],
};
/** The same network with one-second blocks, for short tests. */
export const XLNC_SMOKE: Network = { ...XLNC, name: 'xlnc-local-smoke', blockPeriodSeconds: 1 };

export const nativeNetwork = (smoke = false): Network => ({
  ...(smoke ? XLNC_SMOKE : XLNC),
  nativeDevnet: true,
});

export function assertNativeNetwork(network: Network): void {
  const profile = network.blockPeriodSeconds === 1 ? XLNC_SMOKE : XLNC;
  if (
    network.nativeDevnet !== true ||
    network.name !== profile.name ||
    network.chainId !== profile.chainId ||
    network.validators !== profile.validators ||
    network.blockPeriodSeconds !== profile.blockPeriodSeconds ||
    network.rpcPort !== profile.rpcPort
  ) throw new Error('XLNC_NATIVE_DEVNET_REQUIRED');
}

/** The observer owns the slot after the genesis authorities, so an authority that joins later skips it. */
export const rpcPort = (network: Network, node: Node): number =>
  network.rpcPort + (node === OBSERVER ? network.validators : node < network.validators ? node : node + 1);
export const p2pPort = (network: Network, node: Node): number => rpcPort(network, node) + P2P_OFFSET;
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

export function generatorConfig(deployer: string, network: Network) {
  const blockperiodseconds = network.blockPeriodSeconds;
  return {
    genesis: {
      config: {
        chainId: network.chainId,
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
    blockchain: { nodes: { generate: true, count: network.validators } },
  };
}

export function validateGenesis(value: unknown, network: Network) {
  if (!isRecord(value) || !isRecord(value['alloc']) || !isHexString(value['extraData']))
    throw new Error('XLNC_INVALID_GENESIS');
  const [key] = Object.keys(value['alloc']);
  if (!key) throw new Error('XLNC_GENESIS_DEPLOYER_MISSING');
  const deployer = getAddress('0x' + key);
  const extraData = value['extraData'];
  const expected = { ...generatorConfig(deployer, network).genesis, extraData };
  if (safeStringify(value) !== safeStringify(expected)) throw new Error('XLNC_GENESIS_PROFILE_MISMATCH');
  const rlp = decodeRlp(extraData);
  if (!Array.isArray(rlp) || !Array.isArray(rlp[1])) throw new Error('XLNC_GENESIS_QBFT_INVALID');
  const validators = rlp[1].map(address => {
    if (!isHexString(address, 20) || address === ZeroAddress) throw new Error('XLNC_GENESIS_VALIDATOR_INVALID');
    return address.toLowerCase();
  });
  if (
    validators.length !== network.validators ||
    new Set([...validators, deployer.toLowerCase()]).size !== network.validators + 1 ||
    encodeRlp([ZeroHash, validators, [], '0x', []]) !== extraData
  )
    throw new Error('XLNC_GENESIS_VALIDATOR_SET');
  return { validators, deployer, extraData };
}

// The storage profile belongs to the original installation. Never infer it from the chain ID or period.
const networkIdentity = (genesis: string, nativeDevnet: boolean) =>
  [QBFT_MODULE_SHA256, createHash('sha256').update(genesis).digest('hex')].join(' ') +
  (nativeDevnet ? ' native-devnet' : '');

async function readIdentifiedGenesis(root: string) {
  const raw = await Bun.file(join(root, 'network/genesis.json')).text();
  const expected = await Bun.file(join(root, 'network/identity')).text();
  const nativeDevnet = expected.endsWith(' native-devnet');
  if (expected !== networkIdentity(raw, nativeDevnet)) throw new Error('XLNC_NETWORK_IDENTITY_MISMATCH');
  return { genesis: safeParse(raw), nativeDevnet };
}

export async function readGenesis(root: string, network: Network = XLNC) {
  return validateGenesis((await readIdentifiedGenesis(root)).genesis, network);
}

/**
 * The settings of an existing network, read from its own files. The genesis and the peer address of
 * validator 1 already hold all of them, so a second settings file could only disagree with them.
 */
export async function readNetwork(root: string): Promise<Network> {
  const { genesis, nativeDevnet } = await readIdentifiedGenesis(root);
  const config = isRecord(genesis) && isRecord(genesis['config']) ? genesis['config'] : {};
  const { chainId, qbft } = config;
  const period = isRecord(qbft) ? qbft['blockperiodseconds'] : undefined;
  const port = Number(/^enode:\/\/[a-f0-9]{128}@127\.0\.0\.1:([1-9][0-9]{4})$/i.exec(await readEnode(root, 0))?.[1]);
  const extra = isRecord(genesis) && isHexString(genesis['extraData']) ? decodeRlp(genesis['extraData']) : [];
  const validators = Array.isArray(extra) && Array.isArray(extra[1]) ? extra[1].length : 0;
  if (!Number.isSafeInteger(chainId) || !Number.isSafeInteger(period) || !Number.isSafeInteger(port) || !validators)
    throw new Error('XLNC_NETWORK_SETTINGS_INVALID');
  const known = [XLNC, XLNC_SMOKE].find(n => n.chainId === chainId && n.blockPeriodSeconds === period);
  const network: Network = known ?? {
    name: basename(root),
    chainId: Number(chainId),
    validators,
    blockPeriodSeconds: Number(period),
    rpcPort: port - P2P_OFFSET,
  };
  validateGenesis(genesis, network);
  if (nativeDevnet) {
    const native: Network = { ...network, rpcPort: port - P2P_OFFSET, nativeDevnet: true };
    assertNativeNetwork(native);
    return native;
  }
  return network;
}

/** Authorities with files here: those of the genesis and those that joined later, in order. */
export async function validatorNodes(root: string): Promise<number[]> {
  const numbers = (await readdir(root))
    .flatMap(name => /^validator-([1-9][0-9]?)$/.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => a - b);
  if (!numbers.length || numbers.some((n, i) => n !== i + 1)) throw new Error('XLNC_VALIDATOR_DIRECTORIES');
  return numbers.map(n => n - 1);
}

export const readEnode = async (root: string, node: Node): Promise<string> =>
  (await Bun.file(join(nodeDir(root, node), 'enode.txt')).text()).trim();

/** The address that signs blocks for this node. */
export function enodeSigner(enode: string): string {
  const key = /^enode:\/\/([a-f0-9]{128})@/i.exec(enode)?.[1];
  if (!key) throw new Error('XLNC_ENODE_INVALID');
  return computeAddress('0x04' + key).toLowerCase();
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

export const nodeDir = (root: string, node: Node) =>
  join(root, node === OBSERVER ? 'observer' : `validator-${node + 1}`);

export function fullNodeArgs(network: Network, root: string, node: Node): string[] {
  if (network.nativeDevnet) {
    assertNativeNetwork(network);
    if (node !== OBSERVER && (!Number.isInteger(node) || node < 0 || node >= network.validators))
      throw new Error('XLNC_NATIVE_VALIDATOR_INDEX');
  }
  const data = nodeDir(root, node);
  return [
    `--data-path=${data}`,
    `--node-private-key-file=${join(data, 'key')}`,
    `--genesis-file=${join(root, 'network/genesis.json')}`,
    `--target-gas-limit=${GAS_LIMIT}`,
    '--sync-mode=FULL',
    // The only authority of a network has nobody to wait for.
    `--sync-min-peers=${network.validators === 1 ? 0 : 1}`,
    network.nativeDevnet ? '--data-storage-format=BONSAI' : '--data-storage-format=FOREST',
    ...(network.nativeDevnet && node !== OBSERVER ? ['--snapsync-server-enabled=true'] : []),
    '--discovery-enabled=false',
    '--permissions-nodes-config-file-enabled',
    '--p2p-host=127.0.0.1',
    ...(network.nativeDevnet ? ['--p2p-interface=127.0.0.1', '--nat-method=NONE'] : []),
    `--p2p-port=${p2pPort(network, node)}`,
    '--rpc-http-enabled',
    '--rpc-http-host=127.0.0.1',
    `--rpc-http-port=${rpcPort(network, node)}`,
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

async function installValidator(network: Network, root: string, address: string, index: number): Promise<string> {
  const from = join(root, 'network/keys', address);
  const pub = (await Bun.file(join(from, 'key.pub')).text()).trim().replace(/^0x/, '');
  if (!/^[a-f0-9]{128}$/i.test(pub) || computeAddress(`0x04${pub}`).toLowerCase() !== address.toLowerCase()) {
    throw new Error(`XLNC_VALIDATOR_IDENTITY_MISMATCH:${index}`);
  }
  const data = nodeDir(root, index);
  await mkdir(data, { mode: 0o700 });
  await rename(join(from, 'key'), join(data, 'key'));
  await chmod(join(data, 'key'), 0o600);
  return `enode://${pub}@127.0.0.1:${p2pPort(network, index)}`;
}

const writeNew = (path: string, text: string) => writeFile(path, text, { mode: 0o600, flag: 'wx' });

const allowlist = (enodes: string[]) => `nodes-allowlist=${safeStringify(enodes)}\n`;

/** The node reads this file when it starts. The rename leaves the old or the new list, never half of one. */
export async function replaceAllowlist(root: string, node: number, enodes: string[]): Promise<void> {
  const path = join(nodeDir(root, node), 'permissions_config.toml');
  await writeFile(`${path}.next`, allowlist(enodes), { mode: 0o600 });
  await rename(`${path}.next`, path);
}

async function writePeers(root: string, node: Node, enode: string, peers: string[], allowed: string[]) {
  const data = nodeDir(root, node);
  await writeNew(join(data, 'enode.txt'), enode);
  await writeNew(join(data, 'static-nodes.json'), safeStringify(peers));
  await writeNew(join(data, 'permissions_config.toml'), allowlist(allowed));
}

async function createNode(network: Network, root: string, node: Node): Promise<string> {
  const identity = Wallet.createRandom();
  const dir = nodeDir(root, node);
  await mkdir(dir, { mode: 0o700 });
  await writeNew(join(dir, 'key'), identity.privateKey);
  return `enode://${identity.signingKey.publicKey.slice(4)}@127.0.0.1:${p2pPort(network, node)}`;
}

/** Files of one more authority. It signs nothing until the present ones vote for it. */
export async function addValidatorNode(network: Network, root: string): Promise<number> {
  const present = await validatorNodes(root);
  const enodes = await Promise.all(present.map(node => readEnode(root, node)));
  const node = present.length;
  const enode = await createNode(network, root, node);
  await writePeers(root, node, enode, enodes, [...enodes, enode]);
  return node;
}

async function configurePeers(root: string, network: Network) {
  const addresses = (await readdir(join(root, 'network/keys'))).sort();
  if (addresses.length !== network.validators) throw new Error('XLNC_VALIDATOR_KEY_COUNT');
  const enodes: string[] = [];
  for (const [i, address] of addresses.entries()) enodes.push(await installValidator(network, root, address, i));
  // A native devnet always admits its own observer, including at smoke timing.
  const observer = network === XLNC || network.nativeDevnet ? [await createNode(network, root, OBSERVER)] : [];
  const allowed = [...enodes, ...observer];
  for (const [i, enode] of enodes.entries())
    await writePeers(root, i, enode, enodes.filter(peer => peer !== enode), allowed);
  for (const enode of observer) await writePeers(root, OBSERVER, enode, enodes, allowed);
  return addresses;
}

export async function initializeNetwork(root: string, besu: string, network: Network) {
  if (network.nativeDevnet) assertNativeNetwork(network);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory() || (await readdir(root)).length) {
    throw new Error('XLNC_REQUIRES_FRESH_OUTPUT_DIRECTORY');
  }
  await chmod(root, 0o700);
  const clientVersion = await assertBesuVersion(besu);
  const wallet = Wallet.createRandom();
  const config = generatorConfig(wallet.address, network);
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
  const genesis = validateGenesis(safeParse(raw), network);
  await writeNew(join(root, 'network/identity'), networkIdentity(raw, network.nativeDevnet === true));
  const validators = await configurePeers(root, network);
  if (
    wallet.address !== genesis.deployer ||
    validators.some(address => !genesis.validators.includes(address.toLowerCase()))
  )
    throw new Error('XLNC_GENESIS_IDENTITY_MISMATCH');
  return { clientVersion, wallet, validators, qbft: config.genesis.config.qbft };
}
