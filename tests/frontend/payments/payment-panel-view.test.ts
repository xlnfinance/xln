import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  buildPaymentPanelView,
  buildPaymentPanelViewFromRuntimeView,
  evaluatePaymentLinkJurisdiction,
  FOREIGN_PAYMENT_LINK_ERROR,
  paymentRecipientProfiles,
} from '../../../frontend/src/lib/components/Entity/payments/payment-panel-view';
import { hasCertifiedEntityEncryptionKey } from '../../../frontend/src/lib/components/Entity/payment-routing';
import { buildPaymentRuntimeInput } from '../../../core/node/api/payments/command';

const SOURCE = `0x${'11'.repeat(32)}`;
const HUB = `0x${'22'.repeat(32)}`;
const RECIPIENT = `0x${'33'.repeat(32)}`;
const SIGNER = `0x${'44'.repeat(20)}`;

test('payment panel view projects only payment routing state from replicas', () => {
  const delta = { offdelta: 10n };
  const networkGraph = {
    findPaths: async () => [],
  };
  const replicas = new Map([
    [`${SOURCE}:${SIGNER}`, {
      entityId: SOURCE,
      state: {
        entityId: SOURCE,
        entityEncryptionPublicKey: `0x${'55'.repeat(32)}`,
        config: { hiddenFromPaymentView: true },
        reserves: new Map([[1, 100n]]),
        lockBook: new Map([['lock-1', { accountId: HUB, tokenId: 1, direction: 'outgoing' }]]),
        accounts: new Map([
          [HUB, {
            state: {
              leftEntity: SOURCE,
              rightEntity: HUB,
              deltas: new Map([[1, delta]]),
            },
            activeDispute: { reason: 'test' },
          }],
        ]),
      },
    }],
  ]);

  const view = buildPaymentPanelView({
    entityId: SOURCE,
    replicas: replicas as never,
    profiles: [
      { entityId: SOURCE, name: 'Self', accounts: [], publicAccounts: [], metadata: {} },
      { entityId: RECIPIENT, name: 'Recipient', accounts: [], publicAccounts: [], metadata: {} },
    ] as never,
    networkGraph,
  });

  expect(view.knownRecipientEntities).toEqual([RECIPIENT.toLowerCase()]);
  expect(view.blockedCounterpartyIds.has(HUB.toLowerCase())).toBe(true);
  expect(view.networkGraph).toBe(networkGraph);
  expect(view.replicaMap.size).toBe(1);
  const projected = view.replicaMap.get(`${SOURCE}:${SIGNER}`);
  expect((projected?.state as Record<string, unknown>).entityEncryptionPublicKey).toBeUndefined();
  expect(Object.keys(projected!.state)).toEqual(['accounts']);
  expect(projected?.state.accounts.get(HUB)?.deltas.get(1)).toBe(delta);
  expect((projected?.state as Record<string, unknown>).config).toBeUndefined();
  expect((projected?.state as Record<string, unknown>).reserves).toBeUndefined();
});

test('payment panel view projects payment routing state from runtime adapter frame', () => {
  const delta = { offdelta: 25n };
  const frame = {
    height: 7,
    head: { latestHeight: 7 },
    entities: [
      { entityId: SOURCE, label: 'Source', height: 7 },
      { entityId: HUB, label: 'Hub', height: 7 },
      { entityId: RECIPIENT, label: 'Recipient', height: 7 },
    ],
    activeEntityId: SOURCE,
    activeEntity: {
      summary: { entityId: SOURCE, label: 'Source', height: 7 },
      core: {
        entityId: SOURCE,
        signerId: SIGNER,
        entityEncryptionPublicKey: `0x${'66'.repeat(32)}`,
        lockBook: new Map([['lock-2', { accountId: HUB, tokenId: 1, direction: 'outgoing' }]]),
      },
      accounts: {
        items: [
          {
            state: {
              leftEntity: SOURCE,
              rightEntity: HUB,
              deltas: new Map([[1, delta]]),
            },
            status: 'disputed',
          },
        ],
        nextCursor: null,
        totalItems: 1,
      },
      books: { items: [], nextCursor: null },
    },
  };

  const view = buildPaymentPanelViewFromRuntimeView({
    entityId: SOURCE,
    frame: frame as never,
  });

  expect(view.knownRecipientEntities).toEqual([HUB.toLowerCase(), RECIPIENT.toLowerCase()]);
  expect(view.blockedCounterpartyIds.has(HUB.toLowerCase())).toBe(true);
  expect(view.networkGraph).toBeNull();
  const projected = view.replicaMap.get(`${SOURCE}:${SIGNER.toLowerCase()}`);
  expect((projected?.state as Record<string, unknown>).entityEncryptionPublicKey).toBeUndefined();
  expect(Object.keys(projected!.state)).toEqual(['accounts']);
  expect(projected?.state.accounts.get(HUB.toLowerCase())?.deltas.get(1)).toBe(delta);
});

test('payment links wait for the first view frame before judging network identity across URL, paste and scan', () => {
  const emptyView = buildPaymentPanelViewFromRuntimeView({
    entityId: SOURCE,
    frame: null,
  });
  expect(emptyView.viewFrameLoaded).toBe(false);
  expect(evaluatePaymentLinkJurisdiction({ jurisdictionId: 'Sepolia' }, emptyView)).toBe('hold');
  expect(evaluatePaymentLinkJurisdiction({ jurisdictionId: '' }, emptyView)).toBe('accept');

  const frameWithoutActive = buildPaymentPanelViewFromRuntimeView({
    entityId: SOURCE,
    frame: {
      height: 1,
      head: { latestHeight: 1 },
      entities: [],
      activeEntityId: SOURCE,
      activeEntity: null,
    } as never,
  });
  expect(frameWithoutActive.viewFrameLoaded).toBe(false);
  expect(evaluatePaymentLinkJurisdiction({ jurisdictionId: 'Sepolia' }, frameWithoutActive)).toBe('hold');

  const depository = `0x${'ab'.repeat(20)}`;
  const registry = `0x${'cd'.repeat(20)}`;
  const loadedView = buildPaymentPanelViewFromRuntimeView({
    entityId: SOURCE,
    frame: {
      height: 7,
      head: { latestHeight: 7 },
      entities: [],
      activeEntityId: SOURCE,
      activeEntity: {
        summary: {
          entityId: SOURCE,
          label: 'Source',
          height: 7,
          jurisdiction: {
            name: 'Sepolia',
            chainId: 11155111,
            depositoryAddress: depository,
            entityRegistryAddress: registry,
          },
        },
        core: {
          entityId: SOURCE,
          signerId: SIGNER,
          config: {
            jurisdiction: {
              name: 'Sepolia',
              chainId: 11155111,
              depositoryAddress: depository,
              entityRegistryAddress: registry,
            },
          },
        },
        accounts: { items: [], nextCursor: null, totalItems: 0 },
        books: { items: [], nextCursor: null },
      },
    } as never,
  });
  expect(loadedView.viewFrameLoaded).toBe(true);
  expect(evaluatePaymentLinkJurisdiction({ jurisdictionId: 'Sepolia' }, loadedView)).toBe('accept');
  expect(evaluatePaymentLinkJurisdiction({ jurisdictionId: `11155111:${depository}` }, loadedView)).toBe('accept');
  expect(evaluatePaymentLinkJurisdiction({ jurisdictionId: 'Ethereum' }, loadedView)).toBe('reject');
  expect(FOREIGN_PAYMENT_LINK_ERROR).toBe(
    'This payment link is for a different network. Switch networks, or ask for a link on yours.',
  );

  const panelSource = readFileSync(
    new URL('../../../frontend/src/lib/components/Entity/payments/PaymentPanel.svelte', import.meta.url),
    'utf8',
  );
  expect(panelSource.match(/ingestParsedInvoice\(/g)?.length).toBeGreaterThanOrEqual(5);
  expect(panelSource).toContain('if (heldInvoice && paymentView.viewFrameLoaded)');
  expect(panelSource).toContain("evaluatePaymentLinkJurisdiction(importedInvoiceIntent, paymentView) !== 'accept'");
});

test('payment key coverage requires one certified Entity encryption key', () => {
  const profile = {
    entityId: HUB,
    entityEncryptionPublicKey: 'invalid',
    runtimeSignature: `0x${'11'.repeat(65)}`,
    metadata: {
      profileHanko: '0x01',
    },
  };
  expect(hasCertifiedEntityEncryptionKey(new Map(), [profile] as never, HUB)).toBe(false);
  profile.entityEncryptionPublicKey = `0x${'21'.repeat(32)}`;
  expect(hasCertifiedEntityEncryptionKey(new Map(), [profile] as never, HUB)).toBe(true);
});

test('PaymentPanel consumes PaymentPanelView instead of owning full env reads', () => {
  const panel = readFileSync('frontend/src/lib/components/Entity/payments/PaymentPanel.svelte', 'utf8');
  const accountWorkspace = readFileSync('frontend/src/lib/components/Entity/workspace/AccountWorkspaceView.svelte', 'utf8');
  const tabs = readFileSync('frontend/src/lib/components/Entity/workspace/shell/EntityPanelTabs.svelte', 'utf8');

  expect(panel).toContain('export let paymentView: PaymentPanelView');
  expect(panel).toContain('export let actionRuntimeEnv: RuntimeReplica | null');
  expect(panel).toContain('export let submitRuntimeInput');
  expect(panel).toContain('await submitRuntimeInput(buildPaymentRuntimeInput({');
  expect(buildPaymentRuntimeInput({
    entityId: SOURCE,
    signerId: SIGNER,
    targetEntityId: RECIPIENT,
    tokenId: 1,
    deliveryMode: 'instant',
    description: ' invoice ',
    route: { path: [SOURCE, HUB, RECIPIENT], hops: [], totalFee: 2n, senderAmount: 102n, recipientAmount: 100n },
  })).toEqual({
    runtimeTxs: [],
    entityInputs: [{
      entityId: SOURCE,
      signerId: SIGNER,
      entityTxs: [{
        type: 'htlcPayment',
        data: {
          targetEntityId: RECIPIENT, tokenId: 1, amount: 100n, maxSenderDebit: 102n,
          route: [SOURCE, HUB, RECIPIENT], deliveryMode: 'instant', description: 'invoice',
        },
      }],
    }],
    jInputs: [],
  });
  expect(panel).toContain('function resolveProjectedSignerId');
  expect(panel).toContain('function resolvePaymentSignerId(env: RuntimeReplica | null)');
  expect(panel).toContain('const resolvedSignerId = resolvePaymentSignerId(currentEnv)');
  expect(panel).toContain('paymentProjectionReady &&');
  expect(panel).not.toContain("throw new Error('Environment not ready')");
  expect(panel).not.toContain('currentEnv &&\n    activeIsLive');
  expect(panel).not.toContain('submitEntityInputs');
  expect(panel).not.toContain('export let env');
  expect(panel).not.toContain('env.state.eReplicas');
  expect(panel).not.toContain('currentEnv?.gossip?.getProfiles');
  expect(panel).not.toContain('getXLN');
  expect(panel).not.toContain('env.gossip');
  expect(panel).not.toContain('infrastructure?.p2p');
  expect(panel).not.toContain('ensureGossipProfiles');
  expect(panel).not.toContain('refreshGossip?.');
  expect(panel).not.toContain('/api/gossip/profile');
  expect(panel).toContain('refreshPaymentRuntimeGossip');
  expect(panel).toContain('sendRuntimeDebugEvent');
  expect(panel).toContain('flashPaymentSubmitted(Math.round(performance.now() - t0))');
  expect(panel).toContain('flashPaymentSubmitted(0)');
  expect(panel).toContain('Payment submission pending');
  expect(panel).toContain('Payment submitted.');
  expect(panel).toContain('<span>Submitted');
  expect(panel).not.toContain('Payment confirmed.');
  expect(panel).not.toContain('Payment complete');
  expect(panel).not.toContain('<span>Paid');
  expect(panel).not.toContain('buildNetworkAdjacency(env');
  expect(accountWorkspace).toContain('export let paymentView: PaymentPanelView');
  expect(accountWorkspace).toContain('{paymentView}');
  expect(accountWorkspace).toContain('{submitRuntimeInput}');
  expect(tabs).toContain('paymentView = displayProjectionFrame');
  expect(tabs).toContain('frame: displayProjectionFrame');
  expect(tabs).toContain('buildPaymentPanelViewFromRuntimeView');
  expect(tabs).toContain('runtimeQueryClient.readPaymentRoutes');
  expect(tabs).toContain('actionRuntimeEnv?.gossip?.getNetworkGraph?.()');
  expect(tabs).toContain('networkGraph: paymentRuntimeGraph');
  expect(tabs).toContain('{paymentView}');

  const viewSource = readFileSync('frontend/src/lib/components/Entity/payments/payment-panel-view.ts', 'utf8');
  expect(viewSource).not.toContain('RuntimeReplica,');
  expect(viewSource).not.toContain('actionRuntimeEnv');
  expect(viewSource).not.toContain('gossip?.getNetworkGraph');
  expect(viewSource).toContain('networkGraph?: PaymentRuntimeGraph | null');
});

test('PaymentPanel clears every delayed payment callback on destroy', () => {
  const panel = readFileSync('frontend/src/lib/components/Entity/payments/PaymentPanel.svelte', 'utf8');
  const destroyStart = panel.indexOf('onDestroy(() => {');
  const destroyEnd = panel.indexOf('\n  });', destroyStart);
  const destroy = panel.slice(destroyStart, destroyEnd);
  expect(destroy).toContain('clearTimeout(paymentSubmissionTimer)');
  expect(destroy).toContain('clearTimeout(autoRouteRetryTimer)');
});

test('payment gossip refresh is owned by runtime store operation', () => {
  const source = readFileSync('frontend/src/lib/stores/xlnStore.ts', 'utf8');

  expect(source).toContain('export async function refreshPaymentRuntimeGossip');
  expect(source).toContain('const xln = env ? await getXLN() : null;');
  expect(source).toContain("if (!env) {");
  expect(source).toContain('PAYMENT_PREFLIGHT_GOSSIP_PROJECTION_ONLY');
  expect(source).toContain('return { profiles: Array.from(mergedProfiles.values()), announced };');
  expect(source).toContain('env.gossip.announce(profile)');
  expect(source).toContain('env.infrastructure?.p2p?.syncProfiles?.()');
  expect(source).toContain('xln?.ensureGossipProfiles');
  expect(source).toContain('xln?.refreshGossip?.(env)');
  expect(source).not.toContain("if (!env) throw new Error('Runtime env is not loaded')");
  expect(source).toContain('export function sendRuntimeDebugEvent');
});


test('payment suggestions exclude another chain or Depository even when the hub names match', () => {
  const jurisdiction = { name: 'Testnet', chainId: 31337, depositoryAddress: `0x${'ab'.repeat(20)}` };
  const view = buildPaymentPanelViewFromRuntimeView({ entityId: SOURCE, frame: {
    entities: [
      { entityId: SOURCE, label: 'Self', jurisdiction },
      { entityId: HUB, label: 'H2', jurisdiction: { ...jurisdiction, name: 'Renamed network' } },
      { entityId: RECIPIENT, label: 'H2', jurisdiction: { ...jurisdiction, chainId: 31338 } },
      { entityId: `0x${'55'.repeat(32)}`, label: 'H2', jurisdiction: { ...jurisdiction, depositoryAddress: `0x${'cd'.repeat(20)}` } },
      { entityId: `0x${'66'.repeat(32)}`, label: 'H2', jurisdiction: { name: 'Testnet' } },
    ],
  } as never });
  expect(paymentRecipientProfiles(view.profiles, SOURCE).map(profile => profile.entityId)).toEqual([SOURCE, HUB]);
  expect(paymentRecipientProfiles(view.profiles, `0x${'77'.repeat(32)}`)).toEqual([]);
});
