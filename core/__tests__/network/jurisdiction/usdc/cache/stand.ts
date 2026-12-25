import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcProvider } from 'ethers';
import { receiptSession } from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/access';
import { createRpcReceiptBatch } from '../../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { readAuthenticatedReceiptRange } from '../../../../../jurisdiction/adapter/receipt-root';
import { prepareAuthenticatedWatcherIngress } from '../../../../../jurisdiction/adapter/rpc-public';
import { createUsdcFixture, stopFixtureChildren, until } from '../../../../market/startup/usdc-session/fixture';

type Fixture = Awaited<ReturnType<typeof createUsdcFixture>>;
type Role = 'user' | 'hub' | 'mm';
type Call = { method: string; params: unknown[] };
export const trace = (target: string) => {
  const calls: Call[] = [];
  const state: { delay?: () => Promise<void>; damage?: boolean; dropAck?: boolean } = {};
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const raw = JSON.parse(body);
      const batch: Call[] = Array.isArray(raw) ? raw : [raw];
      calls.push(...batch);
      const headers = new Headers({ 'content-type': 'application/json' });
      const auth = request.headers.get('x-xln-watcher');
      if (auth) headers.set('x-xln-watcher', auth);
      const response = await fetch(target, { method: 'POST', headers, body, signal: request.signal });
      if (state.dropAck && batch[0]?.method === 'xln_settleReceipts') {
        await response.arrayBuffer();
        return new Response(null, { status: 502 });
      }
      if (batch[0]?.method !== 'eth_getBlockReceipts') return response;
      const bytes = await response.arrayBuffer();
      if (state.delay) await state.delay();
      if (!state.damage) return new Response(bytes);
      const reply = JSON.parse(new TextDecoder().decode(bytes));
      (Array.isArray(reply) ? reply[0] : reply).result[0].cumulativeGasUsed = '0x1';
      return Response.json(reply);
    },
  });
  return { calls, state, url: server.url.origin, stop: () => server.stop(true) };
};

const launchGateway = async (fixture: Fixture, env: NodeJS.ProcessEnv, name: string, initial: string) => {
  const process = fixture.launch(
    name,
    'jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway.ts',
    ['--api-base', fixture.apiBase],
    env,
  );
  const logs = () => readFileSync(join(fixture.root, name + '.log'), 'utf8');
  const events = (event: string) =>
    logs()
      .split('\n')
      .filter(line => /^USDC_RECEIPT_CACHE(_IPC)?:/.test(line))
      .map(line => JSON.parse(line.slice(line.indexOf(':') + 1)))
      .filter(record => record.event === event);
  const wait = (event: string, count = 1) =>
    until(event, async () => {
      if (process.exitCode !== null || process.signalCode) throw new Error('GATEWAY_EXIT:' + logs().slice(-800));
      return events(event).length >= count;
    });
  await wait(initial);
  await until('relay', async () => logs().includes('service.listen'));
  return {
    process,
    logs,
    events,
    wait,
    pid: () => Number(events('ready').at(-1).pid),
    stop: (signal?: NodeJS.Signals) => stopFixtureChildren([process], signal),
  };
};

export const stand = async () => {
  const fixture = await createUsdcFixture({ operators: 'defer' });
  fixture.closeGateway();
  const upstreams = [...fixture.rpcUpstreams.values()].map(trace);
  const access = receiptSession(fixture.root);
  const token = (role: Role) => access.watcher(role).XLN_J_WATCHER_RECEIPT_TOKEN!;
  let sequence = 0;
  const launch = (extra: NodeJS.ProcessEnv = {}, initial = 'ready') =>
    launchGateway(
      fixture,
      {
        PATH: process.env['PATH'],
        ...access.gateway,
        ETH_SEPOLIA_RPC: upstreams[0]!.url,
        ARB_SEPOLIA_RPC: upstreams[1]!.url,
        ...extra,
      },
      'cache-' + ++sequence,
      initial,
    );
  const lanes = fixture.chains.map((chain, index) => {
    const direct = new JsonRpcProvider([...fixture.rpcUpstreams.values()][index]!, chain.chainId, {
      staticNetwork: true,
      cacheTimeout: -1,
    });
    const upstream = upstreams[index]!;
    const batch = (role: Role, signal?: AbortSignal, url = chain.rpc) =>
      createRpcReceiptBatch(url, 'individual', signal, undefined, token(role));
    const receipts = () => upstream.calls.filter(c => c.method === 'eth_getBlockReceipts');
    const headers = () => upstream.calls.filter(c => c.method === 'eth_getBlockByNumber');
    return { direct, chain, upstream, batch, receipts, headers };
  });
  const close = async () => {
    for (const lane of lanes) lane.direct.destroy();
    for (const proxy of upstreams) proxy.stop();
    await fixture.close();
  };
  return { fixture, token, launch, lanes, close };
};
export type Lane = Awaited<ReturnType<typeof stand>>['lanes'][number];

export const positions = async ({ direct, chain }: Lane) => {
  const logs = await direct.getLogs({ address: chain.tokens.USDC.address, fromBlock: 1 });
  return logs.map(({ blockNumber: height, blockHash }) => ({ height, blockHash }));
};

export const verify = async (
  lane: Lane,
  role: Role,
  from: number,
  to: number,
  options: { url?: string; signal?: AbortSignal; parent?: string; after?: () => void } = {},
) => {
  const url = options.url ?? lane.chain.rpc;
  const gateway = new JsonRpcProvider(url, lane.chain.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const scope = lane.batch(role, options.signal, url).openRange!();
  let success = false;
  try {
    const range = await readAuthenticatedReceiptRange(
      (m, p) => gateway.send(m, p),
      from,
      to,
      [lane.chain.tokens.USDC.address],
      { chainId: lane.chain.chainId, indexedEvents: { checkpoints: [] }, receiptBatch: scope.batch },
    );
    options.after?.();
    prepareAuthenticatedWatcherIngress(
      range,
      options.parent ? { height: from - 1, hash: options.parent, finalized: true } : undefined,
    );
    success = true;
    return range;
  } finally {
    await scope.settle(success);
    gateway.destroy();
  }
};
