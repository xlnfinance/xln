import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import { TypedDataEncoder, toQuantity, verifyTypedData } from 'ethers';
import type { Page } from 'playwright';
import { confirmInMetaMask } from '../../../../.scratch/usdc-poc-metamask-only/approve-prototype/metamask';
import { deserializeTaggedJson, safeStringify } from '../../../../core/protocol/serialization';
import type { Offer } from '../../../src/journey/terms';
import { nextResponse, signButton, timeout, type Wallet } from '../../metamask-browser';
import type { observeRpc } from '../../rpc-observer';
import { gatewayFees } from '../publication/fee-history';
import { readStatus, type Stand } from './recovery/status';

type ReviewedOffer = Omit<Offer, 'feeEstimates'> & { feeEstimates?: Offer['feeEstimates'] };
type AuthorizationBody = Partial<ReviewedOffer> & { error?: string };
type Ingress = ReturnType<typeof observeRpc>;

const local = { maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n };
const sepoliaSource = { maxFeePerGas: 23_000_000n, maxPriorityFeePerGas: 100n };
const sepoliaTarget = { maxFeePerGas: 50_000_000n, maxPriorityFeePerGas: 0n };
const rejectedFee = 'HOSTED_JOURNEY_QUOTE_OR_TARIFF_CHANGED';

export async function readDisplayedOffer(response: Awaited<ReturnType<typeof nextResponse>>) {
  const offer = deserializeTaggedJson(await response.text()) as ReviewedOffer;
  assert.equal(offer.status, 'awaitingAuthorization');
  if (offer.feeEstimates) assert(offer.feeEstimates.source && offer.feeEstimates.target && offer.feeEstimates.cover);
  return offer;
}

async function setTargetBaseFee(stand: Stand, baseFee: bigint) {
  const { targetProvider } = stand;
  await targetProvider.send('anvil_setNextBlockBaseFeePerGas', [toQuantity(baseFee)]);
  await targetProvider.send('evm_mine', []);
  const block = await targetProvider.getBlock('latest');
  assert(block && block.baseFeePerGas === baseFee, 'Anvil did not mine the requested base fee');
  const live = await gatewayFees(stand.targetUpstream.rpc, stand.targetChainId);
  assert(live.maxFeePerGas !== null && live.maxPriorityFeePerGas !== null);
  if (stand.sepoliaLimits) assert.equal(live.maxPriorityFeePerGas, 0n);
  return {
    block: block.number,
    baseFeePerGas: baseFee,
    maxFeePerGas: live.maxFeePerGas,
    maxPriorityFeePerGas: live.maxPriorityFeePerGas,
  };
}

async function signDisplayedOffer(wallet: Wallet, page: Page, stand: Stand, offer: ReviewedOffer) {
  const request = nextResponse(page, 'journey/authorize', 'any');
  await signButton(page, 'Authorize this run').click({ timeout });
  const result = await confirmInMetaMask(wallet, request);
  const { digest, signature } = result.request().postDataJSON();
  const {
    domain,
    types: { EIP712Domain: _domain, ...types },
    message,
  } = offer.typedData;
  assert.equal(digest, offer.digest);
  assert.equal(TypedDataEncoder.hash(domain, types, message), digest);
  assert.equal(verifyTypedData(domain, types, message, signature).toLowerCase(), stand.wallet.address.toLowerCase());
  await expect(page.getByText('Waiting for the Runtime or MetaMask.', { exact: true })).toBeHidden({ timeout });
  return {
    code: result.status(),
    body: deserializeTaggedJson(await result.text()) as AuthorizationBody,
  };
}

function displayLimits(offer: ReviewedOffer, sepoliaLimits: boolean) {
  const { sourceGas, targetGas, coverGas } = offer.terms;
  const expected = sepoliaLimits
    ? { source: sepoliaSource, target: sepoliaTarget, cover: sepoliaTarget }
    : { source: local, target: local, cover: local };
  const actual = { source: sourceGas, target: targetGas, cover: coverGas };
  for (const label of ['source', 'target', 'cover'] as const) {
    assert.equal(actual[label].maxFeePerGas, expected[label].maxFeePerGas, label);
    assert.equal(actual[label].maxPriorityFeePerGas, expected[label].maxPriorityFeePerGas, label);
  }
  return actual;
}

async function rejectAboveCap(wallet: Wallet, page: Page, stand: Stand, ingress: Ingress, offer: ReviewedOffer) {
  const live = await setTargetBaseFee(stand, stand.sepoliaLimits ? 26_000_000n : 6_000_000_000n);
  const { target, cover } = displayLimits(offer, stand.sepoliaLimits);
  assert(live.maxFeePerGas > target.maxFeePerGas && live.maxFeePerGas > cover.maxFeePerGas);
  const response = await signDisplayedOffer(wallet, page, stand, offer);
  assert.deepEqual(response, { code: 409, body: { error: rejectedFee } });
  const status = await readStatus(wallet, stand);
  assert.deepEqual(status.authorization, { status: 'required', expiresAt: null });
  assert(Object.values(status.receipts).every(receipt => receipt === null));
  assert(!ingress.rawTransactions.length && !stand.targetUpstream.rawTransactions.length);
  console.log('JOURNEY_FEE_ABOVE_CAP', safeStringify({ runId: stand.runId, digest: offer.digest, live, response }));
}

function verifyRefreshedEstimates(
  body: AuthorizationBody,
  offer: ReviewedOffer,
  live: Awaited<ReturnType<typeof setTargetBaseFee>>,
) {
  const { target: displayedTarget, cover: displayedCover } = offer.feeEstimates ?? {};
  assert(displayedTarget && displayedCover);
  const { target, cover } = body.feeEstimates ?? {};
  assert(target && cover);
  assert(target.maxFeePerGas > displayedTarget.maxFeePerGas && cover.maxFeePerGas > displayedCover.maxFeePerGas);
  assert.equal(target.maxFeePerGas, live.maxFeePerGas);
  assert.equal(cover.maxFeePerGas, live.maxFeePerGas);
  assert.deepEqual(body.terms, offer.terms);
  assert.deepEqual(body.typedData, offer.typedData);
}

async function authorizeRisingFee(wallet: Wallet, page: Page, stand: Stand, offer: ReviewedOffer) {
  const live = await setTargetBaseFee(stand, stand.sepoliaLimits ? 20_000_000n : 3_000_000_000n);
  const { targetGas, coverGas } = offer.terms;
  const displayedTarget = offer.feeEstimates?.target?.maxFeePerGas ?? targetGas.maxFeePerGas;
  const displayedCover = offer.feeEstimates?.cover?.maxFeePerGas ?? coverGas.maxFeePerGas;
  assert(
    live.maxFeePerGas > displayedTarget && live.maxFeePerGas > displayedCover,
    'The target fee did not rise after review',
  );
  if (offer.feeEstimates)
    assert(live.maxFeePerGas < targetGas.maxFeePerGas && live.maxFeePerGas < coverGas.maxFeePerGas);
  const { code, body } = await signDisplayedOffer(wallet, page, stand, offer);
  const evidence = {
    runId: stand.runId,
    digest: offer.digest,
    displayedTarget,
    displayedCover,
    targetGas,
    coverGas,
    refreshedEstimates: body.feeEstimates,
    authorizedDigest: body.digest,
    live,
    code,
    error: body.error,
  };
  console.log('JOURNEY_FEE_RISE_AUTHORIZATION', safeStringify(evidence));
  assert.equal(code, 200, body.error ?? 'Authorization rejected');
  assert.equal(body.digest, offer.digest);
  assert.equal(body.status, 'authorized');
  if (offer.feeEstimates) verifyRefreshedEstimates(body, offer, live);
  assert.deepEqual((await readStatus(wallet, stand)).authorization, {
    status: 'authorized',
    expiresAt: offer.terms.expiresAt,
  });
}

export async function verifyReviewedFeeCaps(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  ingress: Ingress,
  offer: ReviewedOffer,
) {
  const { targetProvider } = stand;
  assert.match(await targetProvider.send('web3_clientVersion', []), /anvil/i);
  assert(!ingress.rawTransactions.length && !stand.targetUpstream.rawTransactions.length);
  // The target fixture mines an empty block each second. Hold it at the tested
  // fee while MetaMask signs, then restore the ordinary fixture block cadence.
  await targetProvider.send('evm_setIntervalMining', [0]);
  try {
    if (offer.feeEstimates) await rejectAboveCap(wallet, page, stand, ingress, offer);
    await authorizeRisingFee(wallet, page, stand, offer);
    assert(!ingress.rawTransactions.length && !stand.targetUpstream.rawTransactions.length);
  } finally {
    await targetProvider.send('evm_setIntervalMining', [1]);
  }
}
