import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import { Transaction, Wallet as FixtureWallet, type TransactionRequest } from 'ethers';
import { confirmInMetaMask } from '../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { walletApprovalAbi } from '../../core/runtime/j-submit/evm/wallet-approval';
import { ERC20Mock__factory } from '../../jurisdictions/typechain-types';
import { evidenceFromWires, inspectWires } from './approval-wal';
import type { startApprovalStand } from './deposit-stand';
import { api, isEndpoint, nextResponse, openReact, signButton, signIn, timeout, type Wallet } from './metamask-browser';
import { observeRpc, rawWire, reached, sendRaw } from './rpc-observer';

type Stand = Awaited<ReturnType<typeof startApprovalStand>>;
type Observer = ReturnType<typeof observeRpc>;
const amount = 1_000_000n;
const approvalEndpoint = 'e2r/approval';
export const gatewayFor = (stand: Stand) => stand.origin + api + 'e2r/rpc/' + stand.chainId;

export async function hostedHeight(stand: Stand): Promise<number> {
  const response = await fetch(stand.origin + '/api/state', { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200, await response.clone().text());
  const state = (await response.json()) as { height: number; runtimeId: string };
  assert.equal(state.runtimeId, stand.config.runtimeId);
  return state.height;
}

async function rejectedSubstitutions(stand: Stand, wallet: Wallet, raw: string) {
  const tx = Transaction.from(raw);
  assert(tx.from && tx.to && tx.maxFeePerGas !== null && tx.maxPriorityFeePerGas !== null);
  const fixture = FixtureWallet.fromPhrase(stand.wallet.phrase);
  const request = {
    type: tx.type,
    data: tx.data,
    to: tx.to,
    nonce: tx.nonce,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    value: tx.value,
    chainId: tx.chainId,
  };
  const variations: Array<[string, TransactionRequest, typeof fixture?]> = [
    ['amount', { data: walletApprovalAbi.encodeFunctionData('approve', [stand.depositoryAddress, amount + 1n]) }],
    ['spender', { data: walletApprovalAbi.encodeFunctionData('approve', [stand.wallet.address, amount]) }],
    ['token', { to: stand.depositoryAddress }],
    ['nonce', { nonce: tx.nonce + 1 }],
    ['chain', { chainId: tx.chainId + 1n }],
    ['fee', { maxFeePerGas: tx.maxFeePerGas * 100n }],
    ['payer', {}, FixtureWallet.createRandom()],
  ];
  const rejected: Record<string, string> = {};
  for (const [field, changed, signer = fixture] of variations) {
    const invalid = await signer.signTransaction({ ...request, ...changed });
    const answer = await sendRaw(gatewayFor(stand), invalid);
    assert(answer.error, `Gateway accepted substituted ${field}`);
    assert.equal(answer.error.code, -32000);
    rejected[field] = answer.error.message;
  }
  const response = await prepareApproval(wallet, stand, { runId: 'foreign-run' });
  assert.equal(response.status(), 400, await response.text());
  rejected['runId'] = (await response.json()).error;
  return rejected;
}

const prepareApproval = (wallet: Wallet, stand: Stand, extra: Record<string, unknown> = {}) =>
  wallet.context.request.post(stand.origin + api + approvalEndpoint, {
    headers: { origin: stand.origin },
    data: { entityId: stand.entityId, tokenId: stand.tokenId, amount: String(amount), ...extra },
  });

function assertWalletWire(stand: Stand, raw: string, request: Record<string, string>) {
  const tx = Transaction.from(raw);
  assert(tx.hash && tx.from && tx.to && tx.maxFeePerGas !== null && tx.maxPriorityFeePerGas !== null);
  assert.equal(tx.from.toLowerCase(), stand.wallet.address.toLowerCase());
  assert.equal(tx.to.toLowerCase(), stand.tokenAddress.toLowerCase());
  assert.equal(tx.chainId, BigInt(stand.chainId));
  assert.equal(tx.nonce, Number(request['nonce']));
  assert.equal(tx.value, 0n);
  assert.equal(tx.data, walletApprovalAbi.encodeFunctionData('approve', [stand.depositoryAddress, amount]));
  assert(tx.gasLimit <= BigInt(request['gas']!));
  assert(tx.maxFeePerGas <= BigInt(request['maxFeePerGas']!));
  assert(tx.maxPriorityFeePerGas <= BigInt(request['maxPriorityFeePerGas']!));
  return tx;
}

async function preCommitCut(stand: Stand, wallet: Wallet, ingress: Observer, upstream: Observer) {
  const first = await openReact(wallet, stand);
  await signIn(wallet, first.page, { ...stand, rpc: ingress.rpc });
  const button = signButton(first.page, 'Approve 1 USDC');
  const prepared = nextResponse(first.page, approvalEndpoint);
  const capture = ingress.pause(call => rawWire(call) !== undefined);
  await button.click({ timeout });
  const grant = await (await prepared).json();
  assert.equal(grant.status, 'awaitingTransaction');
  assert.equal(grant.runId, stand.runId);
  assert.equal(grant.entityId, stand.entityId);
  const call = await confirmInMetaMask(wallet, reached(capture.seen, 'MetaMask signed approve at the selected RPC'));
  const raw = rawWire(call);
  assert(raw);
  const tx = assertWalletWire(stand, raw, grant.transaction);
  const beforeSubstitutions = await hostedHeight(stand);
  const rejected = await rejectedSubstitutions(stand, wallet, raw);
  assert.equal(await hostedHeight(stand), beforeSubstitutions);
  assert.deepEqual(upstream.rawTransactions, []);
  const before = upstream.pause(
    call =>
      call.method === 'eth_getTransactionCount' &&
      String(call.params?.[0]).toLowerCase() === stand.wallet.address.toLowerCase() &&
      call.params?.[1] === 'pending',
  );
  capture.resume(true);
  await reached(before.seen, 'production gateway approval nonce lookup before admission');
  await first.page.close();
  await stand.stop(true);
  before.resume(false);
  const wal = await inspectWires(stand.directory, stand.config, stand.baseline.walHeight);
  assert.deepEqual(wal.approvals, []);
  assert.equal(wal.height, beforeSubstitutions);
  assert.equal(await stand.provider.getTransaction(tx.hash!), null);
  assert.deepEqual(upstream.rawTransactions, []);
  console.log(
    'APPROVAL_BEFORE_COMMIT',
    JSON.stringify({
      runId: stand.runId,
      hash: tx.hash,
      nonce: tx.nonce,
      walHeight: wal.height,
      upstreamSends: 0,
      rejected,
      fees: { maxFee: String(tx.maxFeePerGas), maxPriorityFee: String(tx.maxPriorityFeePerGas) },
      limits: {
        gas: grant.transaction.gas,
        maxFee: grant.transaction.maxFeePerGas,
        maxPriorityFee: grant.transaction.maxPriorityFeePerGas,
      },
    }),
  );
  return { raw, hash: tx.hash!, audit: first.audit };
}

async function postCommitCut(
  stand: Stand,
  wallet: Wallet,
  ingress: Observer,
  upstream: Observer,
  raw: string,
  hash: string,
) {
  await stand.launch();
  const second = await openReact(wallet, stand);
  await signIn(wallet, second.page, { ...stand, rpc: ingress.rpc });
  const prepared = await prepareApproval(wallet, stand);
  assert.equal(prepared.status(), 200, await prepared.text());
  assert.equal((await prepared.json()).status, 'awaitingTransaction');
  const publication = upstream.pause(call => call.method === 'eth_getTransactionByHash' && call.params?.[0] === hash);
  const send = sendRaw(gatewayFor(stand), raw).then(
    result => ({ result }),
    error => ({ error }),
  );
  await reached(publication.seen, 'publisher lookup of the committed approval hash');
  assert.deepEqual(upstream.rawTransactions, []);
  await second.page.close();
  await stand.stop(true);
  publication.resume(false);
  assert('error' in (await send));
  const wal = await inspectWires(stand.directory, stand.config, stand.baseline.walHeight);
  assert.equal(wal.approvals.length, 1);
  assert.equal(wal.approvals[0]?.rawTransaction, raw);
  assert.equal(wal.approvals[0]?.hosted?.runId, stand.runId);
  assert.equal(wal.approvals[0]?.hosted?.entityId, stand.entityId);
  assert.equal(await stand.provider.getTransaction(hash), null);
  console.log(
    'APPROVAL_AFTER_COMMIT',
    JSON.stringify({
      runId: stand.runId,
      hash,
      upstreamSends: 0,
      approvals: evidenceFromWires(wal).approvals,
    }),
  );
  return second.audit;
}

async function postUpstreamCut(
  stand: Stand,
  wallet: Wallet,
  ingress: Observer,
  upstream: Observer,
  raw: string,
  hash: string,
) {
  const publication = upstream.pause(call => rawWire(call) !== undefined);
  const startup = stand.launch();
  startup.catch(() => undefined);
  const recovered = await reached(publication.seen, 'startup publication without a wallet replay');
  assert.equal(rawWire(recovered), raw);
  assert.deepEqual(upstream.rawTransactions, []);
  const dropped = ingress.discardNextReply(call => rawWire(call) === raw);
  // Start an exact client retry while the replacement's already-recovered
  // publisher waits at the upstream boundary, then cut only its reply.
  const retry = wallet.context.request.post(ingress.rpc, {
    data: { jsonrpc: '2.0', id: 2, method: 'eth_sendRawTransaction', params: [raw] },
  });
  retry.catch(() => undefined);
  await reached(dropped.received, 'exact retry at the selected RPC');
  publication.resume(true);
  assert.equal((await reached(dropped.reply, 'upstream acceptance before wallet reply')).result, hash);
  assert.equal((await retry).status(), 503);
  await startup;
  const exact = await sendRaw(gatewayFor(stand), raw);
  assert.equal(exact.result, hash);
  assert.deepEqual(upstream.rawTransactions, [raw]);
  const receipt = await stand.provider.getTransactionReceipt(hash);
  assert(receipt?.status === 1);
  const erc20 = ERC20Mock__factory.createInterface();
  const events = receipt.logs
    .filter(log => log.address.toLowerCase() === stand.tokenAddress.toLowerCase())
    .map(log => erc20.parseLog(log))
    .filter(event => event?.name === 'Approval');
  assert.equal(events.length, 1);
  assert.deepEqual(Array.from(events[0]!.args), [stand.wallet.address, stand.depositoryAddress, amount]);
  const allowance = await ERC20Mock__factory.connect(stand.tokenAddress, stand.provider).allowance(
    stand.wallet.address,
    stand.depositoryAddress,
  );
  assert.equal(allowance, amount);
  console.log(
    'APPROVAL_AFTER_UPSTREAM',
    JSON.stringify({
      runId: stand.runId,
      hash,
      block: receipt.blockNumber,
      blockHash: receipt.blockHash,
      from: receipt.from,
      to: receipt.to,
      status: receipt.status,
      gasUsed: String(receipt.gasUsed),
      allowance: String(allowance),
      upstreamSends: 1,
    }),
  );
}

export async function driveApprovalCuts(stand: Stand, wallet: Wallet, ingress: Observer, upstream: Observer) {
  assert.notEqual(stand.config.runtimeId, stand.wallet.address.toLowerCase());
  const token = ERC20Mock__factory.connect(stand.tokenAddress, stand.provider);
  assert.equal(await token.allowance(stand.wallet.address, stand.depositoryAddress), 0n);
  const { raw, hash, audit: first } = await preCommitCut(stand, wallet, ingress, upstream);
  const second = await postCommitCut(stand, wallet, ingress, upstream, raw, hash);
  await postUpstreamCut(stand, wallet, ingress, upstream, raw, hash);
  const page = await openReact(wallet, stand, (url, status) => status === 409 && isEndpoint(url, 'e2r/transaction'));
  await signIn(wallet, page.page, { ...stand, rpc: ingress.rpc });
  await signButton(page.page, 'Approve 1 USDC').click({ timeout });
  await expect(page.page.getByTestId('approval-hash')).toHaveText(hash, { timeout });
  return { page: page.page, audits: [first, second, page.audit], approvalRaw: raw };
}
