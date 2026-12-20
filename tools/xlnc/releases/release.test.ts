import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { id } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import { copyForReview, prepare, recheck, stageRelease, verifyRelease } from './cli';
import { decodeGovernance, readFromNode } from './node';
import { readPolicy, readPublication } from './policy';

const version = '1.0.0';
const commit = 'c'.repeat(40);
const generatedAt = '2026-01-01T00:00:00.000Z';
const network = {
  chainId: 391337,
  genesisHash: '0x' + '1'.repeat(64),
  governance: '0x' + '2'.repeat(40),
  registry: '0x' + '3'.repeat(40),
};
const keys = Array.from({ length: 3 }, () => generateKeyPairSync('ml-dsa-65'));
const pins = keys.map(({ publicKey }) => publicKey.export({ format: 'der', type: 'spki' }).toString('base64'));
const policy = { ...network, rpcPort: 19455, installedSequence: 6, mode: 'auto', threshold: 2, keys: pins };
const headTime = Math.floor(Date.now() / 1000);
const state = {
  ...network,
  headHeight: 8000,
  headTime,
  headHash: '0x' + '4'.repeat(64),
  sequence: 7,
  manifestSha256: '0x' + '5'.repeat(64),
  publishedHeight: 3000,
  publishedAt: headTime - 172800,
  cancelled: false,
};

describe('local pins and authenticated release state', () => {
  test('only an integer loopback port is accepted, never a supplied host or URL', () => {
    for (const rpcPort of [0, 65536, 0.5, '8080', '8080@example.com', 'https://example.com', null]) {
      expect(() => readPolicy({ ...policy, rpcPort })).toThrow();
    }
    expect(() => readPolicy({ ...policy, rpcHost: 'example.com' })).toThrow();
  });

  test('canonical registry() and release() ABI words are required', () => {
    const word = (value: number) => value.toString(16).padStart(64, '0');
    const registry = '0x' + network.registry.slice(2).padStart(64, '0');
    const data = '0x' + word(7) + state.manifestSha256.slice(2) + word(3000) + word(state.publishedAt);
    expect(decodeGovernance(registry, data + word(0))).toEqual({
      registry: network.registry,
      sequence: 7,
      manifestSha256: state.manifestSha256,
      publishedHeight: 3000,
      publishedAt: state.publishedAt,
      cancelled: false,
    });
    expect(decodeGovernance(registry, data + word(1)).cancelled).toBe(true);
    for (const invalid of [
      data,
      data + word(2),
      data + word(0) + '00',
      data.replace(word(7), word(Number.MAX_SAFE_INTEGER + 1)) + word(0),
    ]) {
      expect(() => decodeGovernance(registry, invalid)).toThrow();
    }
  });

  test('the 48-hour clock starts at inclusion and advances only on a fresh finalized head', () => {
    const pins = readPolicy(policy);
    expect(readPublication(pins, state, headTime).ready).toBe(true);
    expect(readPublication(pins, { ...state, publishedAt: state.publishedAt + 1 }, headTime + 60).ready).toBe(false);
    for (const now of [headTime - 1, headTime + 61])
      expect(() => readPublication(pins, state, now)).toThrow('HEAD_TIME');
  });

  test('invalid, duplicate, wrong-algorithm or weak pins cannot authorize a release', () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    for (const change of [
      { keys: [pins[0], pins[0]] },
      { keys: [pins[0], other] },
      { keys: [...pins, '!'] },
      { keys: [] },
      { keys: [...pins, ...pins, ...pins, ...pins, ...pins, ...pins] },
      { threshold: 0 },
      { threshold: 1 },
      { threshold: 4 },
      { threshold: 2.5 },
      { installedSequence: -1 },
      { mode: 'force' },
      { extra: 1 },
    ])
      expect(() => readPolicy({ ...policy, ...change })).toThrow();
  });

  test('exact network, current publication, sequence and plausible head are mandatory', () => {
    const pins = readPolicy(policy);
    for (const change of [
      { chainId: 1 },
      { governance: network.registry },
      { registry: '0x' + 'a'.repeat(40) },
      { genesisHash: state.headHash },
      { headHash: '0x' + '0'.repeat(64) },
      { sequence: 6 },
      { sequence: 7.01 },
      { sequence: Number.MAX_SAFE_INTEGER + 1 },
      { sequence: '7' },
      { publishedHeight: 0 },
      { publishedHeight: 8001 },
      { publishedHeight: 8000 },
      { publishedAt: headTime - 1 },
      { publishedAt: headTime + 1 },
      { cancelled: true },
      { cancelled: undefined },
      { cancelled: 0 },
      { unknown: true },
      { manifestSha256: '0x' + 'A'.repeat(64) },
    ])
      expect(() => readPublication(pins, { ...state, ...change }, headTime)).toThrow();
    expect(() => readPublication(pins, [], headTime)).toThrow();
  });
});

describe('offline release files', () => {
  let root: string,
    dir: string,
    local: string,
    head: string,
    proofs: string,
    manifest: string,
    node: string,
    react: string;
  const run = () => verifyRelease(local, head, dir);
  const write = (path: string, value: unknown) => writeFileSync(path, safeStringify(value));
  const signature = (bytes: Buffer) =>
    Object.fromEntries(
      keys.slice(0, 2).map(({ publicKey, privateKey }) => [
        createHash('sha256')
          .update(publicKey.export({ format: 'der', type: 'spki' }))
          .digest('hex'),
        sign(null, bytes, privateKey).toString('base64'),
      ]),
    );
  const publish = () => {
    const manifestSha256 = '0x' + createHash('sha256').update(readFileSync(manifest)).digest('hex');
    write(head, { ...state, manifestSha256 });
    return manifestSha256;
  };
  const signAndPublish = () => {
    const manifestSha256 = publish();
    const expected = Buffer.from(
      `XLNC release ML-DSA-65\n391337\n${network.genesisHash}\n${network.governance}\n${network.registry}\n7\n${manifestSha256}\n`,
    );
    write(proofs, signature(expected));
    return expected;
  };
  beforeEach(async () => {
    root = mkdtempSync(join(import.meta.dir, '.release-test-'));
    dir = join(root, 'bundle');
    mkdirSync(dir);
    head = join(root, 'state.json');
    local = join(root, 'policy.json');
    proofs = join(dir, 'release-signatures.json');
    manifest = join(dir, 'release-manifest.json');
    node = join(dir, 'xlnc-node-1.0.0.tar.gz');
    react = join(dir, 'xlnc-react-1.0.0.tar.gz');
    write(local, policy);
    await Bun.Archive.write(node, { 'node.txt': 'XLNC' }, { compress: 'gzip' });
    await Bun.Archive.write(react, { 'index.html': '<title>XLNC wallet</title>' }, { compress: 'gzip' });
    prepare(local, 7, version, commit, generatedAt, dir);
    expect(signAndPublish().equals(readFileSync(join(dir, 'signing-input.bin')))).toBe(true);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('production CLI accepts a 2-of-3 signed pair and refuses pending and cancelled releases', () => {
    const cli = () =>
      Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, 'cli.ts'), 'verify', local, head, dir]);
    const result = cli();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('"dryRun":true');
    expect(run()).toMatchObject({ status: 'eligible', sequence: 7, version, commit });
    const manifestSha256 = publish();
    write(head, { ...state, manifestSha256, publishedAt: state.publishedAt + 1 });
    expect(cli().exitCode).toBe(2);
    write(head, { ...state, manifestSha256, cancelled: true });
    expect(cli().exitCode).toBe(1);
    expect(() => prepare(local, 7, version, commit, generatedAt, dir)).toThrow('EEXIST');
  });

  test('hold and ignore leave the current code alone without inspecting the bundle or network', async () => {
    unlinkSync(head);
    unlinkSync(manifest);
    for (const mode of ['hold', 'ignore']) {
      write(local, { ...policy, mode });
      expect(run()).toEqual({ status: mode });
      expect(await stageRelease(local, dir, join(root, 'out'))).toEqual({ status: mode });
    }
  });

  test('a private copy contains exactly the signed bytes and cannot issue its own staging receipt', () => {
    const output = join(root, 'private');
    const pins = readPolicy(policy);
    const anchor = readPublication(pins, { ...state, manifestSha256: publish() }, headTime);
    for (const path of [dir, join(dir, 'inside'), root]) {
      expect(() => copyForReview(pins, anchor, dir, path)).toThrow('RELEASE_TRUST_PATH');
    }
    expect(() => copyForReview(pins, { ...anchor, ready: false }, dir, output)).toThrow('RELEASE_NOT_READY');
    expect(() => copyForReview(readPolicy({ ...policy, mode: 'hold' }), anchor, dir, output)).toThrow(
      'RELEASE_NOT_READY',
    );
    expect(existsSync(output)).toBe(false);
    const { assets } = copyForReview(pins, anchor, dir, output);
    expect(assets.length).toBe(2);
    expect(statSync(output).mode & 0o077).toBe(0);
    for (const asset of assets) {
      const path = join(output, asset.name);
      const bytes = readFileSync(path);
      expect(bytes.equals(readFileSync(join(dir, asset.name)))).toBe(true);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
      expect(statSync(path).mode & 0o177).toBe(0);
    }
    expect(verifyRelease(local, head, output).status).toBe('eligible');
    expect(existsSync(join(output, 'receipt.json'))).toBe(false);
    expect(existsSync(join(output, 'signing-input.bin'))).toBe(false);
    expect(() => copyForReview(pins, anchor, dir, output)).toThrow('EEXIST');
  });

  test('policy change, supersession, fork, or retreat during copy blocks a receipt', () => {
    const original = readFileSync(local);
    const anchor = readPublication(readPolicy(policy), state, headTime);
    const next = { ...anchor, headHeight: 8001, headTime: headTime + 30, headHash: network.genesisHash };
    recheck(local, original, anchor, next);
    for (const edit of [
      { sequence: 8 },
      { manifestSha256: network.genesisHash },
      { publishedAt: headTime },
      { headHeight: 7999 },
      { headHash: anchor.headHash },
      { headTime: headTime - 1 },
    ]) {
      expect(() => recheck(local, original, anchor, { ...next, ...edit })).toThrow('RELEASE_CHANGED');
    }
    write(local, { ...policy, mode: 'hold' });
    expect(() => recheck(local, original, anchor, next)).toThrow('RELEASE_POLICY_CHANGED');
  });

  test('neither trust input may be supplied by the candidate bundle', () => {
    const insidePolicy = join(dir, 'policy.json');
    const insideHead = join(dir, 'head.json');
    writeFileSync(insidePolicy, readFileSync(local));
    writeFileSync(insideHead, readFileSync(head));
    expect(() => verifyRelease(insidePolicy, head, dir)).toThrow('RELEASE_TRUST_PATH');
    expect(() => verifyRelease(local, insideHead, dir)).toThrow('RELEASE_TRUST_PATH');
  });

  test('preparation rejects unsafe paths, unversioned commits and noncanonical times', () => {
    expect(() => prepare(local, 7, '../1.0.0', commit, generatedAt, dir)).toThrow('RELEASE_VERSION');
    expect(() => prepare(local, 7, version, 'main', generatedAt, dir)).toThrow('RELEASE_COMMIT');
    expect(() => prepare(local, 7, version, commit, '2026-01-01', dir)).toThrow('RELEASE_DATE');
  });

  test('both archives are mandatory and authenticated byte for byte', () => {
    for (const asset of [node, react]) {
      const original = readFileSync(asset);
      writeFileSync(asset, Buffer.alloc(original.length));
      expect(run).toThrow('RELEASE_CONTENT');
      writeFileSync(asset, original);
    }
    unlinkSync(node);
    expect(run).toThrow();
    symlinkSync(react, node);
    expect(run).toThrow();
  });

  test('invalid or duplicate signatures never count, even under different IDs', () => {
    const entries = Object.entries(signature(signAndPublish()));
    const [first, second] = entries;
    if (!first || !second) throw new Error('RELEASE_TEST_SIGNATURES');
    const [id, sig] = first;
    write(proofs, { [id]: sig });
    expect(run).toThrow('RELEASE_QUORUM');
    writeFileSync(proofs, `{"${id}":"${sig}","${id}":"${sig}"}`);
    expect(run).toThrow();
    write(proofs, { [id]: sig, [second[0]]: sig });
    expect(run).toThrow('RELEASE_SIGNATURE');
    write(proofs, { [id]: sig, unknown: sig });
    expect(run).toThrow('RELEASE_SIGNER');
    write(proofs, { [id]: sig, [second[0]]: second[1] + ' ' });
    expect(run).toThrow('RELEASE_BASE64');
  });

  test('signatures cannot be reused for another publication or network', () => {
    const manifestSha256 = publish();
    for (const domain of [
      { governance: '0x' + 'a'.repeat(40) },
      { registry: '0x' + 'b'.repeat(40) },
      { chainId: 1 },
      { genesisHash: state.headHash },
    ]) {
      write(local, { ...policy, ...domain });
      write(head, { ...state, ...domain, manifestSha256 });
      expect(run).toThrow('RELEASE_SIGNATURE');
    }
    write(local, policy);
    write(head, { ...state, sequence: 8, manifestSha256 });
    expect(run).toThrow('RELEASE_SIGNATURE');
  });

  test('a digest must match exact bytes, then signatures, then the complete manifest', () => {
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('"tag":', '"install": "exec", "tag":'));
    expect(run).toThrow('RELEASE_ANCHOR');
    publish();
    expect(run).toThrow('RELEASE_SIGNATURE');
    signAndPublish();
    expect(run).toThrow('RELEASE_CONTENT');
  });
});

test('release read stays pinned across ordinary block production and rejects a changed canonical block', async () => {
  const word = (value: number) => value.toString(16).padStart(64, '0');
  const canonical = '0x' + 'ab'.repeat(32);
  let tips = 0;
  let changed = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { method, params } = await request.json() as { method: string; params: unknown[] };
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
      if (method === 'eth_chainId') return reply('0x' + state.chainId.toString(16));
      if (method === 'eth_syncing') return reply(false);
      if (method === 'qbft_getValidatorsByBlockNumber') return reply([network.registry]);
      if (method === 'eth_call') {
        const data = (params[0] as { data: string }).data;
        expect(params[1]).toBe('0x1f40');
        if (data === id('registry()').slice(0, 10)) return reply('0x' + state.registry.slice(2).padStart(64, '0'));
        return reply('0x' + word(7) + state.manifestSha256.slice(2) + word(3000) + word(state.publishedAt) + word(0));
      }
      const tag = params[0];
      const block = (n: number, hash: string, time: number) =>
        reply({ number: '0x' + n.toString(16), hash, timestamp: '0x' + time.toString(16) });
      if (tag === '0x0') return block(0, network.genesisHash, 0);
      if (tag === '0xbb8') return block(3000, state.headHash, state.publishedAt);
      if (tag === 'latest') return ++tips === 1
        ? block(8000, '0x' + 'AB'.repeat(32), headTime)
        : block(8001, state.headHash, headTime + 30);
      if (tag === '0x1f40') return block(8000, changed ? state.headHash : canonical, headTime);
      throw new Error('Unexpected block tag');
    },
  });
  try {
    const trust = readPolicy({ ...policy, rpcPort: server.port });
    expect((await readFromNode(trust)).headHash).toBe(canonical);
    expect(tips).toBe(1);
    tips = 0;
    changed = true;
    await expect(readFromNode(trust)).rejects.toThrow('RELEASE_UNSTABLE_HEAD');
  } finally {
    server.stop(true);
  }
});
