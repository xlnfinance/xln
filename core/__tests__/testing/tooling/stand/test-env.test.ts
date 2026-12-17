import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStringify } from '../../../../protocol/serialization';
import { LOCAL_TEST_ENV, TEST_ENV_DIR, parseTestEnv, resolveTestEnv } from '../../../../../tools/stand/test-env';

const env = (machines: unknown): string => safeStringify({ name: 'mine', machines });

test('with no environment named a run stays on this machine and names no host', () => {
  for (const processEnv of [{}, { XLN_TEST_ENV: '' }, { XLN_TEST_ENV: 'local' }]) {
    const resolved = resolveTestEnv(processEnv);
    expect(resolved).toBe(LOCAL_TEST_ENV);
    expect(resolved.machines.map(machine => machine.ssh)).toEqual([null]);
  }
});

test('the reference environment names the three Macs and the server by alias only', () => {
  const reference = resolveTestEnv({ XLN_TEST_ENV: 'homakov' });
  expect(reference.machines.map(machine => machine.name)).toEqual(['m5', 'm3', 'm1', 'server']);
  expect(readFileSync(join(TEST_ENV_DIR, 'homakov.json'), 'utf8')).not.toMatch(/\d+\.\d+\.\d+\.\d+|password|key/i);
  const onM5 = resolveTestEnv({ XLN_TEST_ENV: 'homakov', XLN_TEST_MACHINE: 'm5' });
  expect(onM5.machines.find(machine => machine.name === 'm5')?.ssh).toBeNull();
  expect(onM5.machines.find(machine => machine.name === 'm3')?.ssh).toBe('m3');
  expect(() => resolveTestEnv({ XLN_TEST_ENV: 'homakov', XLN_TEST_MACHINE: 'm9' })).toThrow('TEST_ENV_MACHINE_UNKNOWN:m9');
});

test('an environment name cannot leave the folder and an unknown one is refused', () => {
  expect(() => resolveTestEnv({ XLN_TEST_ENV: '../../etc/passwd' })).toThrow('TEST_ENV_NAME_INVALID');
  expect(() => resolveTestEnv({ XLN_TEST_ENV: 'nobody' })).toThrow('TEST_ENV_UNKNOWN:nobody');
  expect(() => parseTestEnv('mine', safeStringify({ name: 'other', machines: [] }))).toThrow('TEST_ENV_NAME_MISMATCH');
});

test('a machine alias cannot carry an ssh option or shell text', () => {
  for (const ssh of ['-oProxyCommand=sh', 'host;id', 'host name', 'a@b@c', '', '$(id)']) {
    expect(() => parseTestEnv('mine', env([{ name: 'box', ssh, use: 'load' }]))).toThrow('TEST_ENV_SSH_ALIAS_INVALID:box');
  }
  expect(parseTestEnv('mine', env([{ name: 'box', ssh: 'me@box.example', use: 'load' }])).machines[0]?.ssh).toBe('me@box.example');
  expect(() => parseTestEnv('mine', env([{ name: 'box', ssh: 'a', use: 'x' }, { name: 'box', ssh: 'b', use: 'y' }])))
    .toThrow('TEST_ENV_MACHINE_NAME_DUPLICATE');
});
