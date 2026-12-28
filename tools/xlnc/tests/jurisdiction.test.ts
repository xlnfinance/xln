import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeRlp, toBeHex, ZeroHash } from 'ethers';
import { XLNC_NETWORK_IDS } from '../../../core/jurisdiction/adapter/chain-ids';
import { assertFree } from '../jurisdiction';
import { fullNodeArgs, generatorConfig, rpcPort, validateGenesis, type Network } from '../network';

const OWN: Network = {
  name: 'acme',
  chainId: XLNC_NETWORK_IDS.first + 7,
  validators: 7,
  blockPeriodSeconds: 5,
  rpcPort: 19_500,
};
const HOME_COMMAND = join(import.meta.dir, '../jurisdiction.ts');

test('an own genesis has its own id, period and number of authorities, and is never taken for another network', () => {
  const deployer = toBeHex(99, 20);
  const validators = Array.from({ length: 7 }, (_, i) => toBeHex(i + 1, 20));
  const base = generatorConfig(deployer, OWN).genesis;
  const genesis = { ...base, extraData: encodeRlp([ZeroHash, validators, [], '0x', []]) };
  expect(genesis.config).toMatchObject({
    chainId: OWN.chainId,
    qbft: { blockperiodseconds: 5, requesttimeoutseconds: 10 },
  });
  expect(validateGenesis(genesis, OWN).validators).toEqual(validators);
  for (const other of [{ validators: 4 }, { chainId: OWN.chainId + 1 }, { blockPeriodSeconds: 30 }])
    expect(() => validateGenesis(genesis, { ...OWN, ...other })).toThrow('XLNC_GENESIS');
});

test('an authority that joins later never gets the port of the observer, and one alone waits for nobody', () => {
  const ports = [...Array.from({ length: 31 }, (_, node) => rpcPort(OWN, node)), rpcPort(OWN, 'observer')];
  expect(new Set(ports).size).toBe(32);
  expect(Math.max(...ports) - OWN.rpcPort).toBeLessThan(40);
  expect(fullNodeArgs(OWN, '/n', 0)).toContain('--sync-min-peers=1');
  expect(fullNodeArgs({ ...OWN, validators: 1 }, '/n', 0)).toContain('--sync-min-peers=0');
});

test('an id or a name that is taken is refused by the name of its owner', () => {
  const taken = [
    { by: 'Sepolia', chainId: 11_155_111 },
    { by: 'acme', chainId: OWN.chainId },
  ];
  expect(() => assertFree('other', OWN.chainId, taken)).toThrow(`CHAIN_ID_TAKEN: ${OWN.chainId} is the id of acme`);
  expect(() => assertFree('sepolia', OWN.chainId + 1, taken)).toThrow('NAME_TAKEN');
  assertFree('other', OWN.chainId + 1, taken);
});

function command(home: string) {
  return async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', HOME_COMMAND, ...args], {
      env: {
        PATH: process.env['PATH'],
        XLN_HOME: home,
        XLN_JURISDICTIONS_PATH: join(home, 'config', 'jurisdictions.json'),
        JAVA_HOME: '/none',
        XLNC_BESU_BIN: '/none',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { text: await new Response(child.stderr).text(), code: await child.exited };
  };
}

test('native deployment refuses existing data and unsupported overrides without opening a node', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xln-native-network-'));
  try {
    const run = command(home);
    const marker = join(home, 'keep');
    await writeFile(marker, 'unchanged');
    for (const flags of [[], ['--smoke']]) {
      expect(await run('native', home, ...flags)).toEqual({
        code: 1, text: 'XLNC_REQUIRES_FRESH_OUTPUT_DIRECTORY\n',
      });
    }
    for (const args of [['native', home, '--port', '19500'], ['native', home, '--validators', '1'],
      ['native', home, '--chain-id', '1'], ['native-start', home, '--smoke'], ['new', 'custom', '--smoke']]) {
      const result = await run(...args);
      expect(result.code).toBe(1);
      expect(result.text).toContain('native <fresh-dir>');
    }
    expect(await readdir(home)).toEqual(['keep']);
    expect(await Bun.file(marker).text()).toBe('unchanged');
  } finally {
    await rm(home, { recursive: true });
  }
});

test('the command refuses an id of the configuration before it writes one file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xln-own-network-'));
  await mkdir(join(home, 'config'));
  const configuration = join(home, 'config', 'jurisdictions.json');
  await writeFile(
    configuration,
    JSON.stringify({ jurisdictions: { theirs: { name: 'theirs', chainId: OWN.chainId } } }),
  );
  const run = command(home);
  const refused = await run('new', 'mine', '--chain-id', String(OWN.chainId));
  expect(refused).toEqual({ text: `XLNC_CHAIN_ID_TAKEN: ${OWN.chainId} is the id of theirs\n`, code: 1 });
  expect((await run('new', 'mine', '--chain-id', '1')).text).toContain(String(XLNC_NETWORK_IDS.first));
  expect((await run('new', 'Mine!', '--chain-id', String(OWN.chainId + 1))).text).toContain('XLNC_NAME');
  expect((await run('show', 'mine')).text).toContain('XLNC_NO_SUCH_NETWORK');
  expect(await Bun.file(join(home, 'networks')).exists()).toBe(false);
});
