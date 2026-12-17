import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { awaitExternalLoad, remoteStackFromEnv, remoteStackStartCommand } from '../../../../scripts/operations/hlt/remote/remote-stack';

const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ XLN_TEST_ENV: 'homakov', ...extra });

test('hubs and generator share a machine unless a stack machine is named', () => {
  expect(remoteStackFromEnv({})).toBeNull();
  expect(remoteStackFromEnv({ XLN_HLT_STACK_MACHINE: '' })).toBeNull();
});

test('a stack machine comes from the caller test environment, never from an address', () => {
  expect(remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'server' }), 'run-1')).toEqual({
    ssh: 'root@xln.finance',
    checkout: '/root/xln-load',
    toolPath: '/root/.local/share/xln/toolchains/bun-1.4.3:/root/.foundry/bin',
    workDir: '/root/xln-load/db-tmp/remote-load/run-1',
  });
  expect(() => remoteStackFromEnv({ XLN_HLT_STACK_MACHINE: 'server' }, 'run')).toThrow('HLT_STACK_MACHINE_UNKNOWN:server');
  expect(() => remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'root@elsewhere' }), 'run'))
    .toThrow('HLT_STACK_MACHINE_UNKNOWN');
  expect(() => remoteStackFromEnv(env({ XLN_TEST_MACHINE: 'm5', XLN_HLT_STACK_MACHINE: 'm5' }), 'run'))
    .toThrow('HLT_STACK_MACHINE_IS_THIS_ONE:m5');
  expect(() => remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'm3' }), 'run'))
    .toThrow('HLT_STACK_MACHINE_HAS_NO_CHECKOUT:m3');
});

test('a generator names its own run folder; only a workload process takes an inherited one', () => {
  const inherited = env({ XLN_HLT_STACK_MACHINE: 'server', XLN_HLT_STACK_DIR: '/root/xln-load/db-tmp/remote-load/another-run' });
  expect(remoteStackFromEnv(inherited, 'mine')?.workDir).toBe('/root/xln-load/db-tmp/remote-load/mine');
  expect(remoteStackFromEnv(inherited)?.workDir).toBe('/root/xln-load/db-tmp/remote-load/another-run');
  expect(() => remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'server' }), 'r'.repeat(82))).toThrow('HLT_STACK_PATH_INVALID');
});

test('a run folder that could carry shell text or leave the stack checkout is refused', () => {
  for (const dir of ['', 'relative/run', '/root/xln-load/run; id', "/root/xln-load/run'x", '/root/xln-load/$(id)',
    '/root/xln-load/../etc', '/root/xln-load/run one', '/root/elsewhere/run']) {
    expect(() => remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'server', XLN_HLT_STACK_DIR: dir })))
      .toThrow('HLT_STACK_PATH_INVALID');
  }
  for (const runName of ["run'; id", '../../etc', 'a/../../b', '']) {
    expect(() => remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'server' }), runName)).toThrow('HLT_STACK_PATH_INVALID');
  }
});

test('the stack starts on the generator port lane, below the machine other work, with plain load settings only', () => {
  const stack = remoteStackFromEnv(env({ XLN_HLT_STACK_MACHINE: 'server' }), 'run-1');
  if (!stack) throw new Error('stack expected');
  const command = remoteStackStartCommand(stack, 20_020, {
    XLN_HLT_USERS: '1000',
    XLN_HLT_MIX: '0:1',
    XLN_TS_ACCOUNT_WORKERS: '4',
    XLN_HLT_STACK_MACHINE: 'server',
    XLN_HLT_LANE_PORT_BASE: '21000',
    XLN_STAND_LOCK_TOKEN: 'secret-token',
    HOME: '/Users/somebody',
  });
  expect(command).toContain("test ! -e '/root/xln-load/db-tmp/remote-load/run-1' && test ! -e '/root/xln-load/db-tmp/remote-load/run-1.pid'");
  expect(command).toContain('XLN_LOCAL_PROD_SMOKE_LOAD_ROLE=stack XLN_LOCAL_PROD_SMOKE_STACK_PORT_BASE=20020');
  expect(command).toContain('XLN_HLT_MIX=0:1 XLN_HLT_USERS=1000 XLN_TS_ACCOUNT_WORKERS=4 nohup nice -n 10 bun');
  for (const absent of ['XLN_HLT_STACK_MACHINE', 'XLN_HLT_LANE_PORT_BASE', 'secret-token', 'somebody']) {
    expect(command).not.toContain(absent);
  }
  expect(() => remoteStackStartCommand(stack, 20_020, { XLN_HLT_MIX: '0:1; id' })).toThrow('HLT_STACK_ENV_VALUE_INVALID:XLN_HLT_MIX');
  expect(command).toContain("export PATH='/root/.local/share/xln/toolchains/bun-1.4.3:/root/.foundry/bin':");
  // No tool path means the machine's own PATH, never an empty entry that would search the checkout.
  expect(remoteStackStartCommand({ ...stack, toolPath: '' }, 20_020, {})).not.toContain('PATH=');
});

test('the stack announces its port base and takes the generator verdict', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xln-remote-stack-test-'));
  try {
    const passed = awaitExternalLoad(workDir, 20_000, 5_000);
    while (true) {
      try {
        expect(readFileSync(join(workDir, 'external-load.ready'), 'utf8')).toBe('20000\n');
        break;
      } catch {
        await Bun.sleep(10);
      }
    }
    writeFileSync(`${workDir}.external-load.done`, 'passed\n');
    await passed;

    rmSync(`${workDir}.external-load.done`);
    const failed = awaitExternalLoad(workDir, 20_000, 5_000);
    writeFileSync(`${workDir}.external-load.done`, 'failed\n');
    await expect(failed).rejects.toThrow('LOCAL_PROD_SMOKE_EXTERNAL_LOAD_FAILED:failed');

    rmSync(`${workDir}.external-load.done`);
    await expect(awaitExternalLoad(workDir, 20_000, 300)).rejects.toThrow('LOCAL_PROD_SMOKE_EXTERNAL_LOAD_TIMEOUT:300');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
