import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import type { JsonRpcProvider } from 'ethers';
import type { prepareHostedJPrefix } from '../../../core/api/server/hosted-wallet/j-prefix/prepare';
import { validateJurisdictionsDataValue } from '../../../core/jurisdiction/adapter/kernel/jurisdiction-loader';
import { deserializeTaggedJson } from '../../../core/protocol/serialization';
import type { CompletedProbeWorker } from './scan';
import { signRestoredEntityFrame, signRestoredJPrefix, type FrameSigningRequest } from './typed-data';
import type { ProbeConfig } from './worker';

type JPrefixView = ReturnType<typeof prepareHostedJPrefix>;
type WalletFixture = Parameters<typeof signRestoredJPrefix>[0];
type E2RIntent = { entityId: string; tokenId: number; amount: string };

export async function waitForAnvil(rpc: string, anvil: Pick<Bun.Subprocess, 'exitCode'>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const reply = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (reply.ok && (await reply.json()).result === '0x7a69') return;
    } catch (error) { if (!(error instanceof TypeError)) throw error; }
    if (anvil.exitCode !== null) throw Error(`Local Anvil exited with ${anvil.exitCode}`);
    await Bun.sleep(50);
  }
  throw Error('Local Anvil did not start');
}

async function spawnHostedServer(config: ProbeConfig, directory: string, seed: string) {
  const { chainId, name, rpcs, contracts, blockTimeMs, entityProviderDeploymentBlock } = config.jurisdiction;
  const rpc = rpcs[0];
  assert(rpc && config.hostedRunId);
  const catalog = join(directory, 'hosted-jurisdictions.json');
  const catalogData = validateJurisdictionsDataValue({
    version: '1',
    lastUpdated: new Date().toISOString(),
    defaults: { timeout: 30_000, retryAttempts: 3, gasLimit: 1_000_000 },
    jurisdictions: { [name]: {
      name, chainId, blockTimeMs, entityProviderDeploymentBlock, contracts, rpc,
      currency: 'ETH', explorer: '', primary: true, status: 'active',
    } },
  });
  await Bun.write(catalog, JSON.stringify(catalogData));
  const lease = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const { port } = lease;
  lease.stop(true);
  const origin = `http://127.0.0.1:${port}`;
  const child = Bun.spawn([process.execPath, 'core/api/server/index.ts', '--host', '127.0.0.1', '--port', String(port)], {
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
      XLN_RUNTIME_SEED: seed, XLN_SKIP_SERVER_BOOTSTRAP: '1', XLN_EXIT_ON_SIGTERM: '1',
      XLN_DB_PATH: join(directory, 'db'), XLN_RDB_ROOT: directory,
      XLN_JURISDICTIONS_PATH: catalog, XLN_USE_PREDEPLOYED_ADDRESSES: 'true', XLN_PREDEPLOYED_JURISDICTION_KEY: name,
      USE_ANVIL: 'true', ANVIL_RPC: rpc,
      XLN_HOSTED_WALLET_ORIGIN: origin, XLN_HOSTED_WALLET_EOA: config.signer,
      XLN_HOSTED_WALLET_RUN_ID: config.hostedRunId,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  return { child, origin };
}

async function waitForResponse(child: Pick<Bun.Subprocess, 'exitCode'>,
  makeRequest: () => Promise<Response>, retryErrors: string[]) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Hosted HTTP server exited during readiness check');
    const response = await makeRequest().catch(error => {
      if (error instanceof TypeError) return null;
      throw error;
    });
    if (response) {
      if (response.status !== 503 || !retryErrors.includes((await response.clone().json()).error)) return response;
    }
    await Bun.sleep(50);
  }
  throw new Error('Hosted startup probe timed out awaiting HTTP response');
}

async function openHostedSession({ child, origin }: Awaited<ReturnType<typeof spawnHostedServer>>,
  config: ProbeConfig, signMessage: (message: string) => Promise<string>) {
  let cookie: string | undefined;
  const post = (path: string, body: unknown) => fetch(`${origin}/api/hosted-wallet/${path}`, {
    method: 'POST', headers: { origin, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6_000),
  });
  const challenge = await waitForResponse(child, () => post('challenge', { chainId: config.jurisdiction.chainId }),
    ['HOSTED_WALLET_RUNTIME_NOT_READY']);
  assert.equal(challenge.status, 200, await challenge.clone().text());
  const { nonce, message } = await challenge.json();
  const loggedIn = await post('login', { nonce, signature: await signMessage(message) });
  assert.equal(loggedIn.status, 200, await loggedIn.clone().text());
  cookie = loggedIn.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  return post;
}

async function readOk<T>(response: Response): Promise<T> {
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return deserializeTaggedJson(text) as T;
}

async function requireSpendingFenced(
  post: Awaited<ReturnType<typeof openHostedSession>>, intent: E2RIntent,
) {
  const response = await post('e2r/prepare', intent);
  assert.equal(response.status, 503, await response.clone().text());
  assert.deepEqual(await response.json(), { error: 'RUNTIME_COMMAND_NOT_READY:j-catchup' });
  return response.status;
}

async function holdForWallet(
  post: Awaited<ReturnType<typeof openHostedSession>>, intent: E2RIntent, restored: JPrefixView,
) {
  const started = performance.now();
  const deadline = started + 65_000;
  for (let remaining = deadline - performance.now(); remaining > 0; remaining = deadline - performance.now()) {
    await Bun.sleep(Math.min(remaining, 5_000));
    const pending = await readOk<JPrefixView>(await post('j-prefix/prepare', { entityId: intent.entityId }));
    assert.deepEqual(pending, restored);
    await requireSpendingFenced(post, intent);
  }
  return Math.round(performance.now() - started);
}

async function commitRecovery(
  post: Awaited<ReturnType<typeof openHostedSession>>, config: ProbeConfig, view: JPrefixView,
  fixture: WalletFixture, provider: JsonRpcProvider,
) {
  const { entityId } = config;
  assert(view.pending);
  const walletProofs = await signRestoredJPrefix(fixture, provider, view.pending, view.depositoryAddress);
  const [prefix, range] = walletProofs.signatures;
  assert(prefix && range);
  const { targetEntityHeight, parentFrameHash } = view.pending.attestation;
  const vote = await readOk<{ status: string }>(await post('j-prefix/attest', {
    entityId, digest: prefix.digest, signature: prefix.signature,
  }));
  assert.equal(vote.status, 'awaitingJEventSignature');
  const draft = await readOk<{ status: string; frame: { height: number; hash: string }; manifest: FrameSigningRequest[] }>(
    await post('j-prefix/j-event/verify', { entityId, digest: range.digest, signature: range.signature,
      targetEntityHeight, parentFrameHash }),
  );
  assert.equal(draft.status, 'awaitingFrameSignatures');
  const [request] = draft.manifest;
  assert(request && draft.manifest.length === 1);
  const proof = await signRestoredEntityFrame({ ...fixture, profile: `${fixture.profile}-frame` },
    provider, request, entityId, draft.frame.height, draft.frame.hash);
  const submission = { entityId, digest: range.digest, frameHash: draft.frame.hash, signatures: [proof.signature] };
  const receipt = await readOk<{ status: string; runtimeHeight: number }>(await post('j-prefix/j-event/commit', submission));
  assert.equal(receipt.status, 'committed');
  assert.deepEqual(await readOk(await post('j-prefix/j-event/commit', submission)), receipt);
  const attestationProof = {
    digest: prefix.digest, signature: prefix.signature, rangeDigest: range.digest, rangeSignature: range.signature,
  };
  const frameProof = { frameHash: draft.frame.hash, targetEntityHeight, parentFrameHash, signatures: [proof.signature] };
  return { walletProofs, receipt, attestationProof, frameProof };
}

export async function probeHostedStartup(
  config: ProbeConfig, prior: JPrefixView, directory: string, seed: string, fixture: WalletFixture,
  provider: JsonRpcProvider, signMessage: (message: string) => Promise<string>,
  inspectCommitted: () => Promise<CompletedProbeWorker>,
) {
  const { child, origin } = await spawnHostedServer(config, directory, seed);
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let committed: Awaited<ReturnType<typeof commitRecovery>>;
  try {
    const post = await openHostedSession({ child, origin }, config, signMessage);
    const { entityId, tokenId } = config;
    const restored = await readOk<JPrefixView>(await post('j-prefix/prepare', { entityId }));
    assert.deepEqual(restored, prior);
    const intent = { entityId, tokenId, amount: '1000000' };
    const refused = await requireSpendingFenced(post, intent);
    const pendingMs = process.argv.includes('--hold-hosted-wallet') ? await holdForWallet(post, intent, restored) : undefined;
    committed = await commitRecovery(post, config, restored, fixture, provider);
    const ready = await waitForResponse(child, () => post('e2r/prepare', intent), ['RUNTIME_COMMAND_NOT_READY:j-catchup']);
    const command = await readOk<{ digest: string; typedData: { primaryType: string } }>(ready);
    assert.equal(command.typedData.primaryType, 'EntityCommand');
    const completed = await readOk<JPrefixView>(await post('j-prefix/prepare', { entityId }));
    assert.equal(completed.certifiedThroughHeight, config.depositBlock);
    assert.equal(completed.scannedThroughHeight, config.scanHead);
    console.log(`PROBE_HOSTED_STARTUP ${JSON.stringify({
      runId: restored.runId, refused, ready: ready.status, receipt: committed.receipt, commandDigest: command.digest,
      scanned: completed.scannedThroughHeight, certified: completed.certifiedThroughHeight, pendingMs,
    })}`);
  } catch (error) {
    if (child.exitCode === null) child.kill();
    await child.exited;
    console.error((await output).join('\n'));
    throw error;
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  config.attestationProof = committed.attestationProof;
  config.frameProof = committed.frameProof;
  config.startupReceiptHeight = committed.receipt.runtimeHeight;
  const { state, output: replay } = await inspectCommitted();
  const { walHeight, ...restored } = state;
  assert(walHeight >= config.startupReceiptHeight);
  assert.deepEqual(restored, { certified: config.depositBlock,
    scanned: config.scanHead, reserve: '1000001', walletKeyPresent: false });
  console.log(replay.split('\n').find(line => line.startsWith('PROBE_HOSTED_STARTUP_TAIL ')));
  console.log(`PROBE_HOSTED_STARTUP_WAL ${JSON.stringify(state)}`);
  return committed.walletProofs;
}
