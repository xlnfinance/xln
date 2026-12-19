import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import { Signature, keccak256 } from 'ethers';
import type { Page } from 'playwright';
import { deserializeTaggedJson } from '../../../../core/protocol/serialization';
import type { PreparedFrame, Receipt } from '../../../src/hosted';
import type { AnchorStatus } from '../../../src/use-initial-anchors';
import { nextResponse, signButton, timeout } from '../../metamask-browser';
import type { Wallet } from '../../metamask-browser';
import { clickUntilIdle, readHost, switchWallet } from '../flow';
import type { startJourneyStand } from '../stand';

type Stand = Pick<Awaited<ReturnType<typeof startJourneyStand>>, 'origin' | 'chainId' | 'targetChainId' | 'runId' | 'evidence'>;
export type BrowserAnchor = {
  entityId: string;
  anchorHeight: number;
  receipt: Receipt;
  claimSignatureHash: string;
  frameSignatureHashes: string[];
};

export async function driveInitialAnchors(wallet: Wallet, page: Page, stand: Stand) {
  const anchors: BrowserAnchor[] = [];
  for (const role of ['source', 'target'] as const) {
    const entityId = role === 'source' ? stand.evidence.sourceEntityId : stand.evidence.targetEntityId;
    const label = `Sign ${role} J-anchor`;
    await expect(signButton(page, label)).toBeEnabled({ timeout });
    await switchWallet(wallet, page, stand, role);
    const prepare = () => readHost<AnchorStatus>(wallet, stand, 'j-anchor/prepare', { entityId });
    const pending = await prepare();
    assert.equal(pending.status, 'awaitingAnchorSignature');
    assert.equal(pending.signingRequest.typedData.message['entityId'], entityId);
    const bind = role === 'source' ? stand.chainId : stand.targetChainId;
    assert.equal(Number(pending.signingRequest.typedData.domain.chainId), bind);
    const signed = await signAnchor(wallet, page, label, pending);
    const committed = await commitAnchor(wallet, page, stand, label, entityId, signed.frame);
    assert.equal((await prepare()).status, 'anchored');
    await expect(page.getByTestId('run-id')).toHaveText(stand.runId, { timeout });
    anchors.push({
      ...committed,
      entityId,
      anchorHeight: pending.anchorHeight,
      claimSignatureHash: signed.signatureHash,
    });
  }
  console.log('JOURNEY_BROWSER_ANCHORS', JSON.stringify({ runId: stand.runId, anchors }));
  return anchors;
}

async function signAnchor(
  wallet: Wallet,
  page: Page,
  label: string,
  pending: Extract<AnchorStatus, { status: 'awaitingAnchorSignature' }>,
) {
  const [verified, clicked] = await Promise.allSettled([
    nextResponse(page, 'j-anchor/verify', 'any'),
    clickUntilIdle(wallet, page, label),
  ]);
  if (verified.status === 'rejected') throw verified.reason;
  const response = verified.value;
  const frame = deserializeTaggedJson(await response.text()) as PreparedFrame;
  console.log(
    'JOURNEY_ANCHOR_MANIFEST',
    JSON.stringify({
      label,
      status: response.status(),
      frameStatus: frame.status,
      digestMatches: frame.digest === pending.signingRequest.digest,
      expectedHeight: pending.targetEntityHeight,
      height: frame.frame?.height,
      manifest: frame.manifest?.map(entry => ({ type: entry.type, primaryType: entry.typedData?.primaryType })),
    }),
  );
  if (clicked.status === 'rejected') throw clicked.reason;
  assert(clicked.value);
  assert.equal(response.status(), 200);
  assert.equal(frame.status, 'awaitingFrameSignatures');
  assert.equal(frame.digest, pending.signingRequest.digest);
  assert.equal(frame.frame.height, pending.targetEntityHeight);
  assert.deepEqual(
    frame.manifest.map(entry => [entry.type, entry.typedData?.primaryType]),
    [
      ['entityFrame', 'EntityFrameCertificate'],
      ['profile', 'EntityProfileCertificate'],
    ],
  );
  const { signature, parentFrameHash } = response.request().postDataJSON();
  assert.equal(parentFrameHash, pending.parentFrameHash);
  return { frame, signatureHash: keccak256(Signature.from(signature).serialized) };
}

async function commitAnchor(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  label: string,
  entityId: string,
  frame: PreparedFrame,
) {
  assert(await clickUntilIdle(wallet, page, `${label} Entity frame`));
  await expect(signButton(page, `${label} Entity profile`)).toBeEnabled({ timeout });
  const committed = nextResponse(page, 'j-anchor/commit');
  assert(await clickUntilIdle(wallet, page, `${label} Entity profile`));
  const response = await committed;
  const receipt = (await response.json()) as Receipt;
  assert.equal(receipt.status, 'committed');
  assert.equal(receipt.entityHeight, frame.frame.height);
  assert.equal(receipt.digest, frame.digest);
  assert.equal(receipt.frameHash, frame.frame.hash);
  assert(receipt.runtimeHeight > stand.evidence.baselineHeight);
  const packet = response.request().postDataJSON();
  assert.equal(packet.entityId, entityId);
  assert.equal(packet.signatures.length, frame.manifest.length);
  assert.deepEqual(await readHost(wallet, stand, 'j-anchor/commit', packet), receipt);
  return {
    receipt,
    frameSignatureHashes: packet.signatures.map((signature: string) => keccak256(Signature.from(signature).serialized)),
  };
}
