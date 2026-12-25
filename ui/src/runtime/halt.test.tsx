import { expect, spyOn, test } from 'bun:test';
import { HDNodeWallet } from 'ethers';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as core from '@xln/core/runtime';
import { clearSignerKeys, prewarmNumericSigners } from '@xln/core/account/crypto';
import { haltRuntimeRequiresOperator } from '@xln/core/runtime/replica/lifecycle';
import type { XLNModule } from '@xln/core/node/api/public/runtime-module';
import * as tabLock from '../../../frontend/src/lib/utils/control/activeTabLock';
import * as session from '../../../frontend/src/lib/security/runtimeSession';
import * as loader from './xln-loader';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
  documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
  head: { appendChild: () => {} },
  querySelector: () => null,
  createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const xln = core as unknown as XLNModule;
const wallet = () => {
  const seed = HDNodeWallet.createRandom().mnemonic!.phrase;
  prewarmNumericSigners(seed, ['1']);
  const env = core.createEmptyEnv(seed, 1);
  env.quietRuntimeLogs = true;
  // Accepted work that will never run.
  core.enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: [{ entityId: `0x${'ab'.repeat(32)}`, signerId: `0x${'cd'.repeat(20)}`, entityTxs: [] }],
  });
  return { seed, env };
};

test('a halted Runtime locks at once: none of its work can finish', async () => {
  const { seed, env } = wallet();
  haltRuntimeRequiresOperator(env, new Error('ROUTE_LOCAL_SIGNER_MISMATCH'));
  try {
    await session.closeRuntimeSession(env, xln);
  } finally {
    clearSignerKeys(seed);
  }
}, 5_000);

test('a close that cannot drain keeps its work summary out of the message', async () => {
  const { seed, env } = wallet();
  try {
    const failure: Error = await session
      .suspendRuntimeActivity(env, { ...xln, waitForRuntimeWorkDrained: async () => false })
      .then(() => { throw new Error('CLOSE_MUST_FAIL'); }, error => error);
    expect(failure.message).toBe('RUNTIME_QUIESCE_FAILED:runtime_work:drain_timeout');
    expect(failure.cause).toMatchObject({ height: 0 });
  } finally {
    await core.closeRuntimeDb(env);
    await core.closeInfraDb(env);
    clearSignerKeys(seed);
  }
}, 15_000);

test('a wallet that goes on from a newer copy does not wait for a hub that never answers it', async () => {
  const { seed, env } = wallet();
  try {
    const height = await session.closeRuntimeSession(
      env, { ...xln, waitForRuntimeWorkDrained: async (_env, _timeoutMs, _quietMs, options) => options?.parkPeerFrames === true },
      async () => env.state.height, { parkPeerFrames: true },
    );
    expect(height).toBe(0);
  } finally {
    clearSignerKeys(seed);
  }
}, 15_000);

test('a halt, an ended access, a failed lock and a refused registration read as sentences', async () => {
  const adapter = await import('./adapter');
  const { haltSentence, WalletCommandsPausedError } = await import('./commands');
  const { RuntimeCommandGate } = await import('../components/RuntimeCommandGate');
  const { FormationError } = await import('../components/Formation');
  const { useApp } = await import('./store');
  const env = { runtimeSeed: 'seed', infrastructure: { halted: true, fatalDebugPayload: { message: 'ROUTE_LOCAL_SIGNER_MISMATCH' } } };
  const quiet = spyOn(console, 'error').mockImplementation(() => {});
  const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_: string, work: () => unknown) => work() } });
  const spies = [
    spyOn(loader, 'getXLN').mockResolvedValue({
      main: async () => env,
      clearSignerKeys: () => {},
      EmbeddedRuntimeAdapter: class {
        mode = 'embedded'; status = 'connected'; authLevel = 'admin'; runtimeId = '0x1';
        commandReady = false; commandReadyReason = 'HALTED_REQUIRES_OPERATOR';
        constructor(private readonly host: { main: (seed: string) => Promise<unknown> }) {}
        connect = async () => void (await this.host.main('seed'));
        onChange = () => () => {}; onStatus = () => () => {}; disconnect = () => {};
      },
    } as unknown as Awaited<ReturnType<typeof loader.getXLN>>),
    spyOn(tabLock, 'adoptActiveTabLock').mockReturnValue(() => {}),
    spyOn(session, 'closeRuntimeSession').mockRejectedValue(new Error('RUNTIME_QUIESCE_FAILED:p2p:x {"type":"observeJRange"}')),
  ];
  try {
    expect(haltSentence()).toContain('Its operator must restart it');
    await adapter.connectEmbedded('seed', '0x1');
    // Static markup reads the initial store state.
    Object.assign(useApp.getInitialState(), { ...useApp.getState(), activeEntityId: '0x2', operatorRuntimeId: '' });
    const banner = renderToStaticMarkup(<MemoryRouter><RuntimeCommandGate /></MemoryRouter>);
    expect(banner).toContain('This wallet hit an error and stopped');
    expect(banner).toContain('Reload wallet</button>');
    expect(banner).not.toContain('HALTED_REQUIRES_OPERATOR');
    expect(new WalletCommandsPausedError('HALTED_REQUIRES_OPERATOR').message).toBe(haltSentence());
    env.infrastructure.fatalDebugPayload.message =
      'RUNTIME_MUTATION_FAILED_RELOAD_REQUIRED:RUNTIME_FRAME_STORAGE_NOT-COMMITTED:QuotaExceededError:write failed';
    expect(haltSentence()).toContain('This browser has no free space left');
    expect(haltSentence()).toContain('Do not clear the data of this site');

    // The key of a page that shows a remote node has an end; the page says so and how to go on.
    Object.assign(useApp.getInitialState(), { commandReadyReason: 'adapter-access-ended' });
    const ended = renderToStaticMarkup(<MemoryRouter><RuntimeCommandGate /></MemoryRouter>);
    expect(ended).toContain('In your terminal, type the line that started this node.');
    expect(ended).not.toContain('adapter-access-ended');
    expect(new WalletCommandsPausedError('adapter-access-ended').message).toContain('In your terminal, type the line that started this node.');

    const locked: Error = await adapter.lockEmbeddedRuntime().then(() => { throw new Error('LOCK_MUST_FAIL'); }, error => error);
    expect(locked.message).toContain('Reload this page before opening it again.');
    expect(locked.message).not.toMatch(/[{}]|RUNTIME_/);

    const refused = renderToStaticMarkup(<MemoryRouter><FormationError chainId={728126428}
      error={`missing revert data (action="estimateGas", data=null, transaction={ "data": "0x${'ab'.repeat(300)}" }, code=CALL_EXCEPTION)`} /></MemoryRouter>);
    expect(refused).toContain('enough of its coin (ETH, or TRX on Tron)');
    expect(refused).toContain('Add TRX for gas');
    expect(refused.replace(/<details>.*?<\/details>/, '')).not.toMatch(/abab|CALL_EXCEPTION/);
  } finally {
    for (const spy of [...spies, quiet]) spy.mockRestore();
    if (locks) Object.defineProperty(navigator, 'locks', locks);
    else Reflect.deleteProperty(navigator, 'locks');
  }
});
