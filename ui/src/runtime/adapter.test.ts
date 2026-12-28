import { expect, spyOn, test } from 'bun:test';
import * as tabLock from '../../../frontend/src/lib/utils/control/activeTabLock';
import * as session from '../../../frontend/src/lib/security/runtimeSession';
import * as loader from './xln-loader';

test('connecting to a remote runtime first closes the embedded one and clears its keys', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= { querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { connectEmbedded, connectRemote, getEmbeddedEnv } = await import('./adapter');

  const order: string[] = [];
  const env = { runtimeSeed: 'seed', state: { eReplicas: new Map() } };
  class Adapter {
    status = 'connected';
    authLevel = 'inspect';
    runtimeId = '0x1';
    onChange = () => () => {};
    onStatus = () => () => {};
    disconnect = () => {};
  }
  const xln = {
    main: async () => env,
    clearSignerKeys: (seed: string) => void order.push(`clear ${seed}`),
    clearHtlcSecrets: () => {},
    EmbeddedRuntimeAdapter: class extends Adapter {
      mode = 'embedded';
      constructor(private readonly host: { main: (seed: string) => Promise<unknown> }) { super(); }
      connect = async () => void (await this.host.main('seed'));
    },
    RemoteRuntimeAdapter: class extends Adapter {
      mode = 'remote';
      connect = async () => void order.push('remote connect');
    },
  };
  const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_: string, work: () => unknown) => work() } });
  const spies = [
    spyOn(loader, 'getXLN').mockResolvedValue(xln as unknown as Awaited<ReturnType<typeof loader.getXLN>>),
    spyOn(tabLock, 'adoptActiveTabLock').mockReturnValue(() => void order.push('release tab')),
    spyOn(session, 'closeRuntimeSession').mockImplementation(async () => void order.push('close runtime')),
  ];
  try {
    await connectEmbedded('seed', '0x1');
    expect(getEmbeddedEnv()).not.toBeNull();
    await connectRemote('ws://127.0.0.1:1/rpc');
    expect(order).toEqual(['close runtime', 'clear seed', 'release tab', 'remote connect']);
    expect(getEmbeddedEnv()).toBeNull();
  } finally {
    for (const spy of spies) spy.mockRestore();
    if (locks) Object.defineProperty(navigator, 'locks', locks);
    else Reflect.deleteProperty(navigator, 'locks');
  }
});
