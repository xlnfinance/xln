#!/usr/bin/env bun
/**
 * Start and run an own network of the XLNC kind: own authorities, own genesis, the same client,
 * rules and contracts as our testnet. All files stay in one private directory on this machine.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { XLNC_NETWORK_IDS } from '../../core/jurisdiction/adapter/chain-ids';
import {
  readJurisdictionsText,
  resolveJurisdictionsJsonPath,
} from '../../core/jurisdiction/adapter/jurisdictions-path';
import { safeParse, safeStringify } from '../../core/protocol/serialization';
import type { Providers } from './deployment-evidence';
import { deployOnce, genesisProviders, jurisdictionsFile, rpcUrl } from './deploy';
import {
  addValidatorNode,
  assertNativeNetwork,
  CHAIN_ID,
  enodeSigner,
  initializeNetwork,
  localRpc,
  nativeNetwork,
  nodeDir,
  OBSERVER,
  p2pPort,
  readEnode,
  readLocalSigner,
  readNetwork,
  replaceAllowlist,
  rpcPort,
  validatorNodes,
  type Network,
} from './network';
import { fundEntity, sendCoins } from './reserve-payments/fund';
import { deployTestTokens } from './reserve-payments/tokens';
import { fields, quantity, requireFact } from './sync/catch-up-proof';
import { rpcReady } from './sync/local-nodes';

const USAGE = `bun run jurisdiction:new <name> --chain-id N [--validators 4] [--block-seconds 30] [--currency XLN] [--port N]
bun run jurisdiction native <fresh-dir> [--smoke]
bun run jurisdiction <native-start|native-stop|native-show> <dir>
bun run jurisdiction <start|stop|show|add-authority|test-tokens> <name>
bun run jurisdiction fund <name> <entityId> <USDC> [--account <hubId>]
bun run jurisdiction fund <name> <address> <coins>
N is a free id from ${XLNC_NETWORK_IDS.first} to ${XLNC_NETWORK_IDS.last}.`;
const MAX_AUTHORITIES = 31;
/** One network owns this many ports from its first one, so every authority it may ever have fits. */
const PORT_BLOCK = 40;
const FIRST_PORT = 19_500;
const TOOLS = 'SET JAVA_HOME (JDK 21) and XLNC_BESU_BIN (made by ops/xlnc/client/build.sh)';

const say = (text: string) => console.log(text);
const networksDir = () => join(process.env['XLN_HOME']?.trim() || join(homedir(), '.xln'), 'networks');
/** The same rule as the wallet's "add a network" form. */
export const networkName = (name: string | undefined): string => {
  requireFact(name && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name), 'NAME: use small letters, digits and hyphens');
  return name;
};
const rootOf = (name: string | undefined) => resolve(networksDir(), networkName(name));

function whole(raw: string | undefined, label: string, min: number, max: number): number {
  const value = raw && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : NaN;
  requireFact(Number.isSafeInteger(value) && value >= min && value <= max, `${label}: a number from ${min} to ${max}`);
  return value;
}

export type Taken = { by: string; chainId: number; rpcPort?: number };

/** Every network that this machine already knows: the configuration and the networks started here. */
export async function takenNetworks(): Promise<Taken[]> {
  const configured = fields(fields(safeParse(readJurisdictionsText(resolveJurisdictionsJsonPath())))['jurisdictions']);
  const known: Taken[] = Object.entries(configured).map(([by, entry]) => ({
    by,
    chainId: Number(fields(entry)['chainId']),
  }));
  const dir = networksDir();
  for (const by of existsSync(dir) ? await readdir(dir) : []) {
    const network = await readNetwork(join(dir, by)).catch(cause => {
      throw new Error(`XLNC_UNFINISHED_NETWORK: ${join(dir, by)} is not complete, move it away first`, { cause });
    });
    known.push({ by, chainId: network.chainId, rpcPort: network.rpcPort });
  }
  return known;
}

export function assertFree(name: string, chainId: number, taken: readonly Taken[]): void {
  const owner = taken.find(entry => entry.chainId === chainId);
  requireFact(!owner, `CHAIN_ID_TAKEN: ${chainId} is the id of ${owner?.by}`);
  requireFact(!taken.some(entry => entry.by.toLowerCase() === name), `NAME_TAKEN: ${name}`);
}

const portFree = (port: number): Promise<boolean> =>
  new Promise((done, fail) => {
    const server = createServer();
    server.once('error', error => ('code' in error && error.code === 'EADDRINUSE' ? done(false) : fail(error)));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });

async function portsFree(network: Network): Promise<boolean> {
  for (let node = 0; node < network.validators; node++)
    for (const port of [rpcPort(network, node), p2pPort(network, node)]) if (!(await portFree(port))) return false;
  return true;
}

async function choosePort(draft: Omit<Network, 'rpcPort'>, asked: number | undefined, taken: readonly Taken[]) {
  const candidates = asked === undefined ? Array.from({ length: 200 }, (_, i) => FIRST_PORT + i * PORT_BLOCK) : [asked];
  for (const port of candidates) {
    if (taken.some(entry => entry.rpcPort !== undefined && Math.abs(entry.rpcPort - port) < PORT_BLOCK)) continue;
    if (await portsFree({ ...draft, rpcPort: port })) return port;
  }
  throw new Error(asked === undefined ? 'XLNC_NO_FREE_PORTS' : `XLNC_PORT_TAKEN: ${asked}`);
}

/** The operating system's list is the only record of what runs, so it cannot go stale. */
async function nodeProcess(root: string, node: number): Promise<number | undefined> {
  const list = Bun.spawn(['ps', '-axww', '-o', 'pid=,command='], { stdout: 'pipe', stderr: 'inherit' });
  const text = await new Response(list.stdout).text();
  requireFact((await list.exited) === 0, 'PROCESS_LIST');
  // First the launcher, then the client that replaces it under the same process id.
  const line = text
    .split('\n')
    .find(
      row => row.includes(`--data-path=${nodeDir(root, node)} `) || row.trimEnd().endsWith(` run ${root} ${node + 1}`),
    );
  return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
}

async function until(done: () => Promise<boolean>, label: string, seconds: number): Promise<void> {
  const deadline = performance.now() + seconds * 1000;
  while (!(await done())) {
    requireFact(performance.now() < deadline, `TIMEOUT: ${label}`);
    await Bun.sleep(250);
  }
}

const head = async (network: Network, node: number) =>
  quantity(await localRpc(rpcPort(network, node), 'eth_blockNumber'));

/** The nodes keep running after this command ends. Our own server runs the same launcher under systemd. */
async function startNodes(network: Network, root: string, nodes: readonly number[]): Promise<void> {
  const { JAVA_HOME, XLNC_BESU_BIN, HOME, PATH, BESU_OPTS } = process.env;
  requireFact(JAVA_HOME && XLNC_BESU_BIN, TOOLS);
  const launcher = join(import.meta.dir, `devnet${extname(import.meta.path)}`);
  for (const node of nodes) {
    if (await nodeProcess(root, node)) continue;
    const log = await open(join(root, `validator-${node + 1}.log`), 'a', 0o600);
    try {
      spawn(process.execPath, ['--no-env-file', launcher, 'run', root, String(node + 1)], {
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
        env: {
          JAVA_HOME,
          XLNC_BESU_BIN,
          HOME,
          PATH,
          BESU_OPTS: BESU_OPTS ?? '-Xms128m -Xmx768m -XX:ActiveProcessorCount=2',
        },
      }).unref();
    } finally {
      await log.close();
    }
  }
  for (const node of nodes)
    await until(
      async () => {
        if (await rpcReady(network, node)) return true;
        requireFact(await nodeProcess(root, node), `NODE_STOPPED: see ${join(root, `validator-${node + 1}.log`)}`);
        return false;
      },
      `validator ${node + 1}`,
      90,
    );
}

async function start(network: Network, root: string): Promise<void> {
  const nodes = await validatorNodes(root);
  await startNodes(network, root, nodes);
  const from = await head(network, 0);
  await until(async () => (await head(network, 0)) > from, 'the next block', 90 + 6 * network.blockPeriodSeconds);
  say(`${network.name}: ${nodes.length} authorities run and make blocks`);
}

async function stopNodes(root: string, nodes: readonly number[]): Promise<void> {
  for (const node of nodes) {
    const pid = await nodeProcess(root, node);
    if (pid) process.kill(pid, 'SIGTERM');
  }
  for (const node of nodes)
    await until(async () => !(await nodeProcess(root, node)), `validator ${node + 1} to stop`, 60);
}

async function stop(network: Network, root: string): Promise<void> {
  await stopNodes(root, await validatorNodes(root));
  say(`${network.name}: stopped`);
}

const authorities = async (network: Network, node = 0): Promise<string[]> => {
  const active = await localRpc(rpcPort(network, node), 'qbft_getValidatorsByBlockNumber', ['latest']);
  requireFact(Array.isArray(active) && active.length > 0, 'AUTHORITIES');
  return active.map(address => String(address).toLowerCase());
};

const configurationPath = (root: string) => join(root, 'jurisdictions.json');

async function show(network: Network, root: string): Promise<void> {
  const running: number[] = [];
  for (const node of await validatorNodes(root)) {
    const up = Boolean(await nodeProcess(root, node)) && (await rpcReady(network, node));
    if (up) running.push(node);
    const signer = enodeSigner(await readEnode(root, node));
    say(`authority ${node + 1}  ${signer}  ${up ? `block ${await head(network, node)}` : 'stopped'}`);
  }
  const [first] = running;
  if (first !== undefined) {
    const active = (await authorities(network, first)).length;
    const quorum = Math.ceil((2 * active) / 3);
    say(`${active} authorities sign, ${quorum} are enough for a block, ${active - quorum} may be down`);
  }
  if (!existsSync(configurationPath(root)))
    return say('no configuration here: this network was not made by jurisdiction:new');
  say(`configuration: ${configurationPath(root)}`);
  const file = fields(safeParse(await Bun.file(configurationPath(root)).text()));
  say(safeStringify(file['jurisdictions'], 2));
}

async function create(name: string, flags: Record<string, string | undefined>): Promise<void> {
  const chainId = whole(flags['chain-id'], 'CHAIN_ID', XLNC_NETWORK_IDS.first, XLNC_NETWORK_IDS.last);
  const draft = {
    name,
    chainId,
    validators: whole(flags['validators'] ?? '4', 'VALIDATORS', 1, MAX_AUTHORITIES),
    blockPeriodSeconds: whole(flags['block-seconds'] ?? '30', 'BLOCK_SECONDS', 1, 30),
  };
  const currency = flags['currency'] ?? 'XLN';
  requireFact(/^[A-Z0-9]{1,12}$/.test(currency), 'CURRENCY: 1 to 12 capital letters or digits');
  const asked = flags['port'] === undefined ? undefined : whole(flags['port'], 'PORT', 1024, 50_000);
  const besu = process.env['XLNC_BESU_BIN'];
  requireFact(besu && process.env['JAVA_HOME'], TOOLS);
  const taken = await takenNetworks();
  assertFree(name, chainId, taken);
  const network: Network = { ...draft, rpcPort: await choosePort(draft, asked, taken) };
  return createNetwork(rootOf(name), besu, network, currency);
}

async function createNetwork(root: string, besu: string, network: Network, currency: string): Promise<void> {
  const { name, chainId } = network;
  await initializeNetwork(root, besu, network);
  say(`${name}: keys of ${network.validators} authorities and the genesis are in ${root}`);
  const providers = genesisProviders(network);
  try {
    await start(network, root);
    say(`${name}: deploying the contracts, one block of ${network.blockPeriodSeconds} s after another`);
    const stack = await deployOnce(root, network, providers, await readLocalSigner(root));
    const settings = {
      name,
      chainId,
      blockTimeMs: network.blockPeriodSeconds * 1000,
      rpc: rpcUrl(network, 0),
      currency,
    };
    const file = jurisdictionsFile(settings, stack.genesisHash, stack);
    await writeFile(configurationPath(root), safeStringify(file, 2), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await stop(network, root);
    throw error;
  } finally {
    providers.forEach(provider => provider.destroy());
  }
  await show(network, root);
}

/** A native installation owns a fresh directory and the fixed loopback ports, never a configured network. */
async function nativeCommand(action: string, root: string, smoke: boolean): Promise<void> {
  const create = action === 'native';
  if (create && existsSync(root)) requireFact(!(await readdir(root)).length, 'REQUIRES_FRESH_OUTPUT_DIRECTORY');
  const network = create ? nativeNetwork(smoke) : await readNetwork(root);
  assertNativeNetwork(network);
  if (!create) {
    requireFact((await validatorNodes(root)).length === network.validators, 'NATIVE_VALIDATOR_COUNT');
    if (action === 'native-show') return show(network, root);
    if (action === 'native-stop') return stop(network, root);
  }
  const besu = process.env['XLNC_BESU_BIN'];
  requireFact(besu && process.env['JAVA_HOME'], TOOLS);
  requireFact(await portsFree(network), 'NATIVE_VALIDATOR_PORT_TAKEN');
  if (!create) return start(network, root);
  for (const port of [rpcPort(network, OBSERVER), p2pPort(network, OBSERVER)])
    requireFact(await portFree(port), `NATIVE_OBSERVER_PORT_TAKEN: ${port}`);
  return createNetwork(root, besu, network, 'XLN');
}

/** One more authority: its key is made here, the present ones admit its node and then vote for it. */
async function addAuthority(network: Network, root: string): Promise<void> {
  requireFact(
    network.chainId !== CHAIN_ID,
    'FOUR_AUTHORITIES_ARE_PINNED: wallets accept XLNC itself only with its four',
  );
  const active = await authorities(network);
  requireFact(active.length < MAX_AUTHORITIES, `AUTHORITY_LIMIT: ${MAX_AUTHORITIES}`);
  const voters: number[] = [];
  let candidate: number | undefined;
  // A run that was interrupted left an authority that nobody voted in. Finish that one first.
  for (const node of await validatorNodes(root)) {
    if (active.includes(enodeSigner(await readEnode(root, node)))) voters.push(node);
    else candidate ??= node;
  }
  for (const node of voters)
    requireFact(await nodeProcess(root, node), `NOT_RUNNING: authority ${node + 1}, start the network first`);
  const node = candidate ?? (await addValidatorNode(network, root));
  const enode = await readEnode(root, node);
  // A node learns whom it may talk to from its file, when it starts. The API that changes the list at run
  // time stays closed. One node restarts at a time, so four or more authorities keep making blocks.
  const everybody = await Promise.all((await validatorNodes(root)).map(known => readEnode(root, known)));
  for (const voter of voters) {
    await replaceAllowlist(root, voter, everybody);
    await stopNodes(root, [voter]);
    await startNodes(network, root, [voter]);
    const reached = await head(network, voters.find(other => other !== voter) ?? voter);
    const seconds = 90 + 6 * network.blockPeriodSeconds;
    await until(
      async () => (await head(network, voter)) > reached,
      `authority ${voter + 1} to make blocks again`,
      seconds,
    );
  }
  await startNodes(network, root, [node]);
  const target = await head(network, 0);
  await until(async () => (await head(network, node)) >= target, 'the new authority to read the chain', 600);

  const signer = enodeSigner(enode);
  const vote = (method: string, rest: unknown[]) =>
    Promise.all(voters.map(voter => localRpc(rpcPort(network, voter), method, [signer, ...rest])));
  await vote('qbft_proposeValidatorVote', [true]);
  try {
    const seconds = 60 + 2 * (active.length + 4) * network.blockPeriodSeconds;
    await until(async () => (await authorities(network)).includes(signer), 'the votes of the authorities', seconds);
  } finally {
    // The client repeats a vote in every block until it is told to stop.
    await vote('qbft_discardValidatorVote', []);
  }
  say(`${network.name}: authority ${node + 1} was voted in`);
  await show(network, root);
}

async function withProviders(network: Network, work: (providers: Providers) => Promise<void>): Promise<void> {
  const providers = genesisProviders(network);
  try {
    await work(providers);
  } finally {
    providers.forEach(provider => provider.destroy());
  }
}
const testTokens = (network: Network, root: string) =>
  withProviders(network, providers => deployTestTokens(network, root, providers));

const ACTIONS: Record<string, (network: Network, root: string) => Promise<void>> = {
  start,
  stop,
  show,
  'add-authority': addAuthority,
  'test-tokens': testTokens,
};

async function main(): Promise<void> {
  const text = { type: 'string' } as const;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      account: text, 'chain-id': text, validators: text, 'block-seconds': text, currency: text, port: text,
      smoke: { type: 'boolean' },
    },
  });
  const [action, name, extra, amount, rest] = positionals;
  const { account, smoke, ...creation } = values;
  if (smoke !== undefined && action !== 'native') throw new Error(USAGE);
  if (action === 'native' || action === 'native-start' || action === 'native-stop' || action === 'native-show') {
    if (!name?.trim() || extra !== undefined || account !== undefined || Object.keys(creation).length)
      throw new Error(USAGE);
    return nativeCommand(action, resolve(name), smoke === true);
  }
  if (action === 'new' && extra === undefined && account === undefined) return create(networkName(name), creation);
  const fund = action === 'fund';
  const run = fund
    ? (network: Network, root: string) =>
        extra?.length === 42 && account === undefined
          ? sendCoins(network, root, extra, amount)
          : withProviders(network, providers =>
              fundEntity(network, root, providers, { entityId: extra, amount, account }),
            )
    : ACTIONS[action ?? ''];
  if (!run || rest !== undefined || Object.keys(creation).length) throw new Error(USAGE);
  if (!fund && (extra !== undefined || account !== undefined)) throw new Error(USAGE);
  const root = rootOf(name);
  requireFact(existsSync(root), `NO_SUCH_NETWORK: ${root}`);
  return run(await readNetwork(root), root);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  process.exit(0);
}
