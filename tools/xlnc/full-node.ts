import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { toQuantity } from 'ethers';
import { isRecord } from '../../core/support/boundary-guards';
import { RpcTransportUnavailableError } from '../../core/protocol/errors/j-adapter-failure';
import { safeParse, safeStringify } from '../../core/protocol/serialization';
import {
  assertBesuVersion, assertContractBesu, assertNativeNetwork, fullNodeArgs, localRpc, nodeDir, OBSERVER, readNetwork, rpcPort,
  type Network,
} from './network';
import { latestCheckpoint, verifyLocalCheckpoint, type Checkpoint } from './sync/checkpoint';
import { fields, quantity, requireFact } from './sync/catch-up-proof';
import { publishObserverFile } from './sync/observer-files';
import { MAINNET_OBSERVER, prepareMainnetObserver } from './sync/mainnet-observer';

// Upstream 25.9.0 treats a QBFT snapshot boundary as a Merge transition and aborts the download.
async function requireSnapModule(besu: string) {
  const lib = join(dirname(await realpath(besu)), '../lib');
  const name = 'besu-ethereum-eth-25.9.0.jar';
  const matches = (await readdir(lib)).filter(file => /^besu-ethereum-eth-[0-9].*\.jar$/.test(file));
  const expected = '1c2b73b880235ac47cd33dfa246ffb5dcde0788c6f56d507af6010558d36f3c7';
  requireFact(matches.length === 1 && matches[0] === name &&
    createHash('sha256').update(await readFile(join(lib, name))).digest('hex') === expected, 'SNAP_BUILD_REQUIRED');
}

function requireFreePort(port: number) {
  return new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
  });
}

export function observerArgs(
  network: Network,
  root: string,
  file: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  // The desktop server owns a stable loopback port. A CLI node needs no browser access.
  const desktopOrigin = env['XLNC_DESKTOP'] === '1' ? env['XLNC_DESKTOP_ORIGIN'] ?? '' : undefined;
  if (desktopOrigin !== undefined) {
    const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(desktopOrigin)?.[1]);
    requireFact(port >= 1024 && port <= 65535, 'DESKTOP_ORIGIN');
  }
  return [
    ...fullNodeArgs(network, root, OBSERVER).filter(arg =>
      !arg.startsWith('--data-storage-format=') && !arg.startsWith('--sync-min-peers=') &&
      !arg.startsWith('--sync-mode=') && !arg.startsWith('--genesis-file=') && !arg.startsWith('--rpc-http-api=')),
    '--rpc-http-api=ETH,NET,WEB3,QBFT',
    ...(desktopOrigin ? ['--rpc-http-cors-origins=' + desktopOrigin] : []),
    ...(network.nativeDevnet ? [] : ['--Xdns-enabled=true']),
    '--sync-mode=SNAP',
    '--snapsync-synchronizer-pre-checkpoint-headers-only-enabled=true',
    '--sync-min-peers=1',
    '--data-storage-format=BONSAI',
    '--Xsynchronizer-fast-sync-pivot-distance=1',
    '--snapsync-server-enabled=false',
    '--Xchain-pruning-enabled=true',
    // The configured QBFT epoch is Besu's minimum safe retention, not the initial download size.
    '--Xchain-pruning-blocks-retained=30000',
    '--genesis-file=' + file,
  ];
}

async function observerGenesis(root: string, pin: Checkpoint): Promise<string> {
  const file = join(nodeDir(root, OBSERVER), 'checkpoint-genesis.json');
  const genesis = fields(safeParse(await readFile(join(root, 'network/genesis.json'), 'utf8')));
  const { number, hash, totalDifficulty } = pin;
  const config = { ...fields(genesis['config']), checkpoint: { number, hash, totalDifficulty } };
  const value = safeStringify({ ...genesis, config });
  if (existsSync(file) && existsSync(join(nodeDir(root, OBSERVER), 'database'))) {
    const existing = fields(safeParse(await readFile(file, 'utf8')));
    const previous = fields(existing['config']);
    const { checkpoint, ...original } = previous;
    requireFact(isRecord(checkpoint) && safeStringify({ ...existing, config: original }) === safeStringify(genesis),
      'OBSERVER_GENESIS_MISMATCH');
  } else {
    await publishObserverFile(file, value);
  }
  return file;
}

// A full sync can take hours. Only a disposable rehearsal has a fixed time budget.
export function observerDeadline(network: Network, startedAt: number) {
  return network.nativeDevnet ? startedAt + 600_000 : Infinity;
}

// The desktop retries temporary outages (75), limits Besu restarts (1) and stops on invalid data (65).
export function observerExitCode(error: unknown): 1 | 65 | 75 {
  if (error instanceof RpcTransportUnavailableError) return 75;
  if (!(error instanceof Error)) return 65;
  // The saved root and the final pre-publication check use the manifest reader directly.
  if (error.message === 'XLNC_DAILY_FUTURE' || error.message === 'XLNC_DAILY_STALE') return 75;
  if (error.message.startsWith('XLNC_OBSERVER_EXIT:') || error.message.startsWith('XLNC_BESU_COMMAND:') ||
      error.message === 'XLNC_OBSERVER_SYNC_TIMEOUT' || ('code' in error && error.code === 'EADDRINUSE')) return 1;
  return 65;
}

const socketErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET',
  'ConnectionRefused', 'ConnectionClosed', 'FailedToOpenSocket',
]);

// localRpc reports HTTP failures separately from malformed JSON-RPC responses.
export function retryObserverRead(error: unknown): boolean {
  if (error instanceof RpcTransportUnavailableError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError' || error.message.startsWith('XLNC_HTTP_')) return true;
  return [error, error.cause].some(value => isRecord(value) &&
    typeof value['code'] === 'string' && socketErrors.has(value['code']));
}

export function requireObserverBlock(pin: Checkpoint, raw: unknown) {
  if (raw === null) throw new RpcTransportUnavailableError('XLNC_CHECKPOINT_UNAVAILABLE');
  const block = fields(raw);
  requireFact(block['hash'] === pin.hash && block['stateRoot'] === pin.stateRoot &&
    quantity(block['number']) === pin.number, 'OBSERVER_ANCHOR');
}

export async function waitForNode(network: Network, pin: Checkpoint, signal: AbortSignal) {
  const port = rpcPort(network, OBSERVER);
  const deadline = observerDeadline(network, Date.now());
  while (!signal.aborted && Date.now() < deadline) {
    await Bun.sleep(500);
    if (signal.aborted) return;
    try {
      const syncing = await localRpc(port, 'eth_syncing');
      if (isRecord(syncing)) continue;
      requireFact(syncing === false, 'OBSERVER_SYNCING');
      const latest = await localRpc(port, 'eth_getBlockByNumber', ['latest', false]);
      if (latest === null) continue;
      const head = fields(latest);
      const height = quantity(head['number']);
      const age = Date.now() - quantity(head['timestamp']) * 1000;
      if (height <= pin.number || age < -5000 || age > 4_000 * network.blockPeriodSeconds) continue;
      if (network.nativeDevnet) await verifyLocalCheckpoint(network, pin);
      else {
        // Reject a conflict before the next read can fail or return a missing block.
        requireFact(await localRpc(port, 'eth_chainId') === toQuantity(network.chainId), 'OBSERVER_ANCHOR');
        const genesis = fields(await localRpc(port, 'eth_getBlockByNumber', ['0x0', false]));
        requireFact(genesis['number'] === '0x0' && genesis['hash'] === pin.genesisHash, 'OBSERVER_ANCHOR');
        requireObserverBlock(pin, await localRpc(port, 'eth_getBlockByNumber', [toQuantity(pin.number), false]));
      }
      if (signal.aborted) return;
      return height;
    } catch (error) {
      if (!retryObserverRead(error)) throw error;
    }
  }
  if (signal.aborted) return;
  throw new Error('XLNC_OBSERVER_SYNC_TIMEOUT');
}

async function rehearsalPoint(root: string, network: Network, signal: AbortSignal) {
  const deadline = Date.now() + 600_000;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await latestCheckpoint(root, network, 12);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'XLNC_CHECKPOINT_TOO_EARLY' || Date.now() > deadline) throw error;
      await Bun.sleep(1000);
    }
  }
}

export async function runObserver(root: string, signal: AbortSignal) {
  const besu = process.env['XLNC_BESU_BIN'];
  if (!besu || !process.env['JAVA_HOME']) throw new Error('XLNC_REQUIRES_XLNC_BESU_BIN_AND_JAVA_HOME');
  const installed = existsSync(join(root, 'network/observer.json'));
  const network = installed ? MAINNET_OBSERVER : await readNetwork(root);
  await requireFreePort(rpcPort(network, OBSERVER));
  if (installed) await assertContractBesu(besu);
  else {
    assertNativeNetwork(network);
    await assertBesuVersion(besu);
  }
  await requireSnapModule(besu);
  const site = installed ? await prepareMainnetObserver(root, signal) : undefined;
  // Besu validates peers only if their announced height exceeds the checkpoint by at least ten blocks.
  const pin = site?.pin ?? await rehearsalPoint(root, network, signal);
  const config = await observerGenesis(root, pin);
  signal.throwIfAborted();
  console.log('XLNC_OBSERVER_CHECKPOINT:' + pin.number);
  const child = spawn(besu, observerArgs(network, root, config, process.env), { stdio: ['ignore', 'inherit', 'inherit'] });
  const pending = new AbortController();
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    pending.abort();
    if (child.exitCode !== null || child.signalCode !== null || escalation) return;
    child.kill('SIGTERM');
    escalation = setTimeout(() => child.kill('SIGKILL'), 20_000);
  };
  const closed = new Promise<void>((done, fail) => {
    child.once('error', fail);
    child.once('exit', (code, reason) => {
      pending.abort();
      if (signal.aborted || escalation) done();
      else fail(new Error('XLNC_OBSERVER_EXIT:' + (reason ?? code)));
    });
  });
  signal.addEventListener('abort', stop, { once: true });
  const ready = waitForNode(network, pin, pending.signal).then(async height => {
    if (height === undefined || signal.aborted || pending.signal.aborted) return;
    if (site) await site.accept();
    if (!signal.aborted && !pending.signal.aborted) console.log('XLNC_OBSERVER_READY:' + height);
  });
  try {
    await Promise.race([closed, ready]);
    await closed;
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    // Drain any in-flight checkpoint read or write even if Besu exited first.
    await Promise.allSettled([ready]);
    try { await closed; } finally { clearTimeout(escalation); }
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (process.env['XLNC_DESKTOP'] === '1') {
    process.stdin.once('end', stop);
    process.stdin.resume();
  }
  const root = resolve(Bun.argv[2] ?? process.env['XLNC_HOME'] ?? join(homedir(), '.xln/xlnc'));
  try {
    await runObserver(root, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error);
      process.exitCode = observerExitCode(error);
    }
  } finally {
    process.stdin.pause();
  }
}
