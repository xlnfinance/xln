import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { computeAddress, toQuantity } from 'ethers';
import * as network from '../network';
import {
  anchorFields,
  checkFull,
  checkOffline,
  checkStopped,
  checkWindow,
  coverage,
  DAY_BLOCKS,
  dayInterval,
  fields,
  header,
  quantity,
  readAnchor,
  requireFact,
  same,
  votedBlock,
  votedHead,
  WINDOW_MS,
  type EncodedAnchor,
  type Header,
  type Mode,
  type Vote,
} from './catch-up-proof';

const observer = network.rpcPort(network.XLNC, network.OBSERVER);

const rpc = network.localRpc;

function address(enode: unknown) {
  requireFact(typeof enode === 'string', 'ENODE');
  const key = /^enode:\/\/([a-f0-9]{128})@/i.exec(enode)?.[1];
  requireFact(key, 'ENODE_KEY');
  return computeAddress('0x04' + key).toLowerCase();
}

async function checkNode(port: number, expected: string) {
  const info = fields(await rpc(port, 'admin_nodeInfo'));
  requireFact(address(info['enode']) === expected, `WRONG_NODE_${port}`);
  requireFact(quantity(await rpc(port, 'eth_chainId')) === network.CHAIN_ID, `WRONG_CHAIN_${port}`);
}

async function block(port: number, height?: number) {
  const tag = height === undefined ? 'latest' : toQuantity(height);
  const head = header(await rpc(port, 'eth_getBlockByNumber', [tag, false]));
  requireFact(height === undefined || head.number === height, 'WRONG_HEIGHT');
  return head;
}

async function collect<T>(reads: Promise<T>[]): Promise<T[]> {
  const values: T[] = [];
  for (const result of await Promise.allSettled(reads)) {
    if (result.status === 'fulfilled') values.push(result.value);
    else console.error('XLNC_VALIDATOR_UNAVAILABLE', result.reason);
  }
  requireFact(values.length >= network.QUORUM, 'INSUFFICIENT_VALIDATORS');
  return values;
}

// Ask for the same height even when one node has already advanced through a block boundary.
async function quorum(validators: string[], fixedHeight?: number) {
  const tips = await collect(
    validators.map(async (signer, i) => {
      const port = network.RPC_PORTS[i];
      requireFact(port && port !== observer, 'VALIDATOR_PORT');
      await checkNode(port, signer);
      return { signer, port, head: await block(port, fixedHeight) };
    }),
  );
  if (fixedHeight !== undefined) return votedBlock(tips);
  const height = tips.map(t => t.head.number).sort((a, b) => b - a)[network.QUORUM - 1];
  requireFact(height, 'NO_BLOCKS');
  const votes = await collect<Vote>(
    tips
      .filter(t => t.head.number >= height)
      .map(async ({ signer, port, head }) => ({
        signer,
        head: head.number === height ? head : await block(port, height),
      })),
  );
  return votedHead(votes, Date.now());
}

async function checkHistory(expected: Header) {
  requireFact(same(await block(observer, expected.number), expected), `OBSERVER_FORK_${expected.number}`);
}

// Report actual occupancy over the cold backlog. Empty-block runs cannot establish a loaded profile.
async function gasProfile(start: number, end: number) {
  let sum = 0;
  let empty = 0;
  for (let from = start + 1; from <= end; from += 512) {
    const count = Math.min(512, end - from + 1);
    const history = fields(await rpc(observer, 'eth_feeHistory', [toQuantity(count), toQuantity(from + count - 1)]));
    const ratios: unknown = history['gasUsedRatio'];
    requireFact(
      quantity(history['oldestBlock']) === from && Array.isArray(ratios) && ratios.length === count,
      'GAS_HISTORY',
    );
    for (const ratio of ratios) {
      requireFact(typeof ratio === 'number' && ratio >= 0 && ratio <= 1, 'GAS_RATIO');
      sum += ratio;
      if (ratio === 0) empty++;
    }
  }
  return { blocks: end - start, emptyBlocks: empty, meanGasUsedRatio: sum / (end - start) };
}

type Network = { validators: string[]; local: string };
async function verify(
  net: Network,
  initial: Header,
  previous: ReturnType<typeof readAnchor> | undefined,
  target: Header | undefined,
  alive: () => boolean,
) {
  while (alive()) {
    try {
      await checkNode(observer, net.local);
      break;
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && ['ECONNREFUSED', 'ConnectionRefused'].includes(String(err.code))))
        throw err;
      await Bun.sleep(250);
    }
  }
  let checked = false;
  let load: Awaited<ReturnType<typeof gasProfile>> | undefined;
  while (alive()) {
    await Bun.sleep(300);
    if ((await rpc(observer, 'eth_syncing')) !== false || (await block(observer)).number < initial.number) continue;
    if (!checked) {
      await checkHistory(initial);
      if (target) await checkHistory(target);
      if (previous) {
        await checkHistory(previous.head);
        load = await gasProfile(previous.latestPossibleHeight, initial.number);
      }
      checked = true;
    }
    const tip = await quorum(net.validators);
    requireFact(tip.number >= initial.number, 'HEAD_REGRESSION');
    const local = await block(observer);
    if (local.number !== tip.number) continue;
    requireFact(same(tip, local), 'OBSERVER_FORK');
    const signers: unknown = await rpc(observer, 'qbft_getValidatorsByBlockNumber', [toQuantity(tip.number)]);
    requireFact(
      Array.isArray(signers) &&
        signers.length === network.VALIDATOR_COUNT &&
        net.validators.every(v => signers.some(s => typeof s === 'string' && s.toLowerCase() === v)),
      'VALIDATOR_SET',
    );
    if ((await rpc(observer, 'eth_syncing')) === false) return { tip, load };
  }
  throw new Error('XLNC_OBSERVER_EXIT_OR_TIMEOUT');
}

// Metadata detects accidental reuse of an already advanced DB. It is not remote attestation.
function fingerprint(database: string) {
  const hash = createHash('sha256');
  const paths = fs.readdirSync(database, { recursive: true, encoding: 'utf8' }).sort();
  requireFact(paths.length, 'EMPTY_DATABASE');
  for (const path of paths) {
    const stat = fs.lstatSync(join(database, path), { bigint: true });
    requireFact(!stat.isSymbolicLink(), 'DATABASE_LINK');
    hash.update(`${path}\0${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}\n`);
  }
  return '0x' + hash.digest('hex');
}

async function checkStoppedPort() {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(observer, '127.0.0.1', () => probe.close(error => (error ? reject(error) : resolve())));
  });
}

// Commit only after validation, shutdown and the timer check. A smoke run consumes the
// database without advancing the daily marker, so the next fingerprint check fails.
export function saveMarker(marker: string, mode: Mode, next: EncodedAnchor, clock: number) {
  readAnchor(next);
  const temp = marker + '.' + process.pid + '.tmp';
  if (mode !== 'smoke') fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
  try {
    const elapsedMs = Math.ceil(performance.now() - clock);
    checkWindow(elapsedMs);
    if (mode !== 'smoke') fs.renameSync(temp, marker);
    return elapsedMs;
  } catch (error) {
    if (mode !== 'smoke') fs.unlinkSync(temp);
    throw error;
  }
}

async function run(root: string, mode: Mode) {
  const startedMs = Date.now();
  const clock = performance.now();
  const besu = process.env['XLNC_BESU_BIN'];
  requireFact(besu && process.env['JAVA_HOME'], 'BESU_AND_JAVA_REQUIRED');
  const version = await network.assertBesuVersion(besu, AbortSignal.timeout(10_000));
  const data = join(root, 'observer');
  const database = join(data, 'database');
  const marker = join(data, 'catch-up.json');
  const raw: unknown = await Bun.file(join(data, 'static-nodes.json')).json();
  requireFact(Array.isArray(raw) && raw.length === network.VALIDATOR_COUNT, 'STATIC_NODES');
  const validators = raw.map(address);
  const genesis = await network.readGenesis(root);
  requireFact(
    validators.every(v => genesis.validators.includes(v)),
    'GENESIS_VALIDATORS',
  );
  const local = address((await Bun.file(join(data, 'enode.txt')).text()).trim());
  requireFact(new Set([...validators, local]).size === network.VALIDATOR_COUNT + 1, 'DUPLICATE_NODE');
  const args = network.fullNodeArgs(network.XLNC, root, network.OBSERVER);
  checkFull(args);
  await checkStoppedPort();
  const previous = mode === 'anchor' ? undefined : readAnchor(await Bun.file(marker).json());
  if (previous) requireFact(fingerprint(database) === previous.fingerprint, 'DATABASE_CHANGED');
  else requireFact(!fs.existsSync(database) && !fs.existsSync(marker), 'FRESH_OBSERVER_REQUIRED');
  const initial = await quorum(validators);
  checkWindow(performance.now() - clock);
  const gap = mode !== 'anchor' && previous ? checkOffline(mode, previous, initial, startedMs) : undefined;
  const target = mode === 'day' && previous ? await quorum(validators, previous.head.number + DAY_BLOCKS) : undefined;
  const interval = target && previous ? dayInterval(previous.head, target) : undefined;
  checkWindow(performance.now() - clock);
  const log = fs.openSync(join(data, 'catch-up.log'), 'a', 0o600);
  const child = Bun.spawn([besu, ...args], { stdout: log, stderr: log });
  fs.closeSync(log);
  let interrupted = false;
  const running = () => child.exitCode === null && child.signalCode === null;
  const hardStop = () => {
    if (running()) child.kill('SIGKILL');
  };
  const interrupt = () => {
    interrupted = true;
    if (running()) child.kill('SIGTERM');
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const alarm = setTimeout(hardStop, WINDOW_MS - (performance.now() - clock));
  const alive = () => !interrupted && running() && performance.now() - clock < WINDOW_MS - 10_000;
  let result;
  try {
    result = await verify({ validators, local }, initial, previous, target, alive);
    requireFact(running(), 'OBSERVER_EXIT');
  } finally {
    const grace = setTimeout(hardStop, 10_000);
    if (running() && !interrupted) child.kill('SIGTERM');
    const exit = await child.exited;
    clearTimeout(alarm);
    clearTimeout(grace);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    requireFact(!interrupted, 'INTERRUPTED');
    checkStopped(performance.now() - clock, exit, child.signalCode);
  }
  const stoppedMs = Date.now();

  const { tip, load } = result;
  const next = { head: anchorFields(tip), startedMs, stoppedMs, fingerprint: fingerprint(database) };
  const elapsedMs = saveMarker(marker, mode, next, clock);
  const timing = {
    blockPeriodSeconds: network.BLOCK_PERIOD_SECONDS,
    previousObserverStoppedMs: previous?.stoppedMs,
    cliStartedMs: startedMs,
    observerStoppedMs: stoppedMs,
    elapsedMs,
  };
  const heads = {
    target,
    interval,
    from: previous?.head,
    fromUpperBound: previous?.latestPossibleHeight,
    initial,
    tip,
    newBlocks: tip.number - initial.number,
  };
  console.log(JSON.stringify({ mode, version, ...coverage(mode, load), ...timing, ...gap, load, ...heads }));
}

if (import.meta.main) {
  const [, , mode, path, ...extra] = Bun.argv;
  requireFact(
    (mode === 'anchor' || mode === 'smoke' || mode === 'cycle' || mode === 'day') && path && !extra.length,
    'USAGE: bun tools/xlnc/sync/catch-up.ts <anchor|smoke|cycle|day> <directory>',
  );
  await run(resolve(path), mode);
}
