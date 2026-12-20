#!/usr/bin/env bun
// bun scripts/release/build-macos-download.ts <approved commit> <Apple Team ID> <new macos-release.json path>
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = 'xlnfinance/xln';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const parse = (bytes: Uint8Array) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
type Release = { version: string; sha: string; teamId: string };

// Fetch anonymously. A private asset accessible to the publisher cannot serve the download button.
async function download(url: string) {
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(180_000) });
  if (response.status !== 200 || !response.url.startsWith('https://')) throw new Error('MAC_DOWNLOAD_UNAVAILABLE');
  return new Uint8Array(await response.arrayBuffer());
}

function verifyManifest(bytes: Uint8Array, { version, sha }: Release) {
  const dir = mkdtempSync(join(tmpdir(), 'xln-mac-'));
  try {
    const file = join(dir, 'release-manifest.json');
    writeFileSync(file, bytes);
    execFileSync('gh', [
      'attestation', 'verify', file, '--repo', repo,
      '--signer-workflow', `${repo}/.github/workflows/distribution-release.yml`,
      '--source-ref', `refs/tags/v${version}`, '--source-digest', sha,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function buildMacosDownload(
  expected: Release,
  get: typeof download,
  attest: (bytes: Uint8Array, release: Release) => void | Promise<void>,
) {
  const { version, sha, teamId } = expected;
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{40}$/.test(sha) || !/^[A-Z0-9]{10}$/.test(teamId)) {
    throw new Error('MAC_RELEASE_INPUT');
  }
  const base = `https://github.com/${repo}/releases/download/v${version}/`;
  const raw = await get(base + 'release-manifest.json');
  await attest(raw, expected);
  const manifest = parse(raw);
  if (manifest.schemaVersion !== 1 || manifest.product !== 'xln finance' || manifest.distribution?.repository !== repo ||
      manifest.version !== version || manifest.tag !== `v${version}` || manifest.commit !== sha ||
      !Array.isArray(manifest.assets)) throw new Error('MAC_RELEASE_MANIFEST');
  const name = `xln-finance-${version}-mac-arm64-signed-notarized.zip`;
  const url = base + name;
  const candidates = manifest.assets.filter((a: { kind: string; name: string }) => a.kind === 'desktop' || a.name === name);
  const asset = candidates[0];
  if (candidates.length !== 1 || asset.kind !== 'desktop' || asset.name !== name ||
      asset.platform !== 'macos-arm64-signed-notarized' || asset.url !== url ||
      !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) throw new Error('MAC_RELEASE_ASSET');
  const summary = asset.releaseProof;
  const proofBytes = await get(url + '.release-proof.json');
  if (summary?.proofSha256 !== digest(proofBytes) || summary.signed !== true ||
      summary.notarized !== true || summary.debuggable !== false) throw new Error('MAC_RELEASE_PROOF');
  const proof = parse(proofBytes);
  const identity = proof.codesignIdentity;
  if (proof.schema !== 'xln:native-release-proof' || proof.version !== version || proof.platform !== 'macos-arm64' ||
      proof.artifact !== name || proof.sha256 !== asset.sha256 || proof.release !== true || proof.signed !== true ||
      proof.notarized !== true || proof.debuggable !== false || proof.teamId !== teamId ||
      typeof identity !== 'string' || !identity.startsWith('Developer ID Application: ') ||
      !identity.endsWith(`(${teamId})`) || summary.signerIdentity !== `${identity} [${teamId}]`) {
    throw new Error('MAC_RELEASE_IDENTITY');
  }
  const zip = await get(url);
  const sha256 = digest(zip);
  if (zip.byteLength !== asset.bytes || sha256 !== asset.sha256) throw new Error('MAC_RELEASE_ZIP');
  return { channel: 'release', version, sha, arch: 'arm64', url, sha256, teamId };
}

if (import.meta.main) {
  const [sha, teamId, output] = process.argv.slice(2);
  if (!sha || !/^[0-9a-f]{40}$/.test(sha) || !teamId || !output) throw new Error('MAC_RELEASE_ARGUMENTS');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: resolve(import.meta.dir, '../..'), encoding: 'utf8',
  }).trim();
  const version = git('show', `${sha}:VERSION`);
  if (!/^\d+\.\d+\.\d+$/.test(version) || git('rev-parse', '--verify', `refs/tags/v${version}^{commit}`) !== sha) {
    throw new Error('MAC_RELEASE_TAG');
  }
  const result = await buildMacosDownload({ version, sha, teamId }, download, verifyManifest);
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
}
