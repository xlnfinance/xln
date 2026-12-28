import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { PendingNumberedRegistration } from '@xln/core/runtime/types';
import type { WalletView } from '../runtime/views';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
  documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
  head: { appendChild: () => {} },
  querySelector: () => null,
  createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { BoardForm, RegistrationsUnderWay, registrationToReview } = await import('./Formation');
const { useApp } = await import('../runtime/store');

const me = `0x${'11'.repeat(20)}`;
const registry = `0x${'22'.repeat(20)}`;
const page = (
  signerId = me, network = 'Testnet', wallet: Pick<WalletView, 'entityId' | 'summaries'> = { entityId: '', summaries: [] },
) => renderToStaticMarkup(
  <MemoryRouter>
    <BoardForm wallet={wallet} signerId={signerId} network={network} chainId={31_337} registry={registry} busy={false} setBusy={() => {}} />
  </MemoryRouter>,
);

const bakery = {
  network: 'Testnet', signerId: me, name: 'Corner Bakery', quorum: '2', approval: null,
  directors: [{ address: me, weight: '1' }, { address: `0x${'33'.repeat(20)}`, weight: '1' }],
};

test('a late refusal returns the submitted board and the error to a form reopened before the reply', () => {
  const { keepFormationDraft, startFormation } = useApp.getState();
  keepFormationDraft(bakery);
  const refuse = startFormation(bakery);
  expect(page()).not.toContain('Corner Bakery');
  const changes: string[] = [];
  const unsubscribe = useApp.subscribe((state, previous) => {
    if (state.formationDraft !== previous.formationDraft) changes.push(state.formationDraft?.name ?? '');
  });
  try {
    refuse('insufficient funds');
    expect(changes).toEqual(['Corner Bakery']);
    const restored = page();
    expect(restored).toContain('value="Corner Bakery"');
    expect(restored).toContain('data-testid="formation-cosigner"');
    expect(restored).toContain('role="alert"');
    expect(page(me, 'Other')).not.toContain('Corner Bakery');
    expect(page(`0x${'44'.repeat(20)}`)).not.toContain('Corner Bakery');
  } finally {
    unsubscribe();
    keepFormationDraft(null);
    useApp.getState().setLastFailure('');
  }
});

test('a late refusal never overwrites an edit, a cleared or resubmitted draft, or a locked wallet', () => {
  const { keepFormationDraft, startFormation, lockAll } = useApp.getState();
  const newer = { ...bakery, name: 'Flower shop' };
  const first = startFormation(bakery);
  keepFormationDraft(newer);
  first('First refusal');
  expect(useApp.getState().formationDraft).toBe(newer);
  const second = startFormation(newer);
  keepFormationDraft(bakery);
  keepFormationDraft(null);
  second('Second refusal');
  expect(useApp.getState().formationDraft).toBeNull();
  const third = startFormation(bakery);
  const fourth = startFormation(newer);
  third('Third refusal');
  expect(useApp.getState().formationDraft).toBeNull();
  lockAll();
  fourth('Fourth refusal');
  expect(useApp.getState().formationDraft).toBeNull();
});

test('returning on another network offers the failed registration and funds only its own signer', () => {
  const { keepFormationDraft, startFormation, setLastFailure } = useApp.getState();
  const other = `0x${'44'.repeat(20)}`;
  const here = `0x${'aa'.repeat(32)}`;
  const there = `0x${'bb'.repeat(32)}`;
  const jurisdiction = { name: bakery.network, chainId: 31_337, entityRegistryAddress: registry };
  const payer = { signerId: me, entityId: there, jurisdiction, label: 'Payer', height: 1 };
  const signerOn = (network: string) => network === bakery.network ? me : other;
  const review = () => registrationToReview(useApp.getState().formationDraft, signerOn);
  const refuse = startFormation(bakery);
  try {
    expect(review()).toBeNull();
    expect(page(other, 'Home')).not.toContain(bakery.name);
    refuse('insufficient funds');
    expect(review()).toBe(bakery.network);
    expect(registrationToReview(useApp.getState().formationDraft, () => other)).toBeNull();
    expect(page(other, 'Home')).not.toContain(bakery.name);

    const wrong = [
      { ...payer, entityId: here, jurisdiction: { ...jurisdiction, name: 'Home' } },
      { ...payer, signerId: other },
      { ...payer, jurisdiction: { ...jurisdiction, chainId: 31_338 } },
      { ...payer, jurisdiction: { ...jurisdiction, entityRegistryAddress: other } },
    ];
    const noWallet = page(me, bakery.network, { entityId: here, summaries: wrong });
    expect(noWallet).toContain('Add ETH for gas on Testnet (chain 31337)');
    expect(noWallet).toContain(me);
    expect(noWallet).not.toContain('/assets');
    expect(noWallet).not.toContain('open Assets');
    const summaries = [...wrong, payer];
    const away = page(me, bakery.network, { entityId: here, summaries });
    expect(away).toContain('Switch to Testnet and open Assets');
    expect(away).not.toContain('href="/assets"');
    expect(page(me, bakery.network, { entityId: there, summaries })).toContain('href="/assets"');
    keepFormationDraft(null);
    expect(review()).toBeNull();
  } finally {
    keepFormationDraft(null);
    setLastFailure('');
  }
});

test('a failed registration keeps the original request only while it is still current', async () => {
  const { createBoardConsent } = await import('../runtime/financial/board-consent');
  const { startFormation, keepFormationDraft, setLastFailure } = useApp.getState();
  const request = createBoardConsent({
    ...bakery, chainId: 31_337, registry: `0x${'22'.repeat(20)}`, thresholdText: bakery.quorum,
  });
  try {
    startFormation({ ...bakery, approval: { request, signatures: [] } })('Network offline');
    expect(useApp.getState().formationDraft?.approval?.request).toBe(request);
    const expired = { ...request, expiresAt: Date.now() - 1 };
    startFormation({ ...bakery, approval: { request: expired, signatures: [] } })('Network offline');
    expect(useApp.getState().formationDraft?.approval).toBeNull();
    expect(useApp.getState().formationDraft?.directors).toEqual(bakery.directors);
  } finally {
    keepFormationDraft(null);
    setLastFailure('');
  }
});

test('the company form comes back as it was typed, until the wallet is locked', () => {
  useApp.getState().keepFormationDraft(bakery);
  const back = page();
  expect(back).toContain('value="Corner Bakery"');
  expect(back).toContain(`value="0x${'33'.repeat(20)}"`);
  expect(page(`0x${'44'.repeat(20)}`)).not.toContain('Corner Bakery');
  useApp.getState().lockAll();
  expect(page()).not.toContain('Corner Bakery');
});

test('a founder who can decide alone is told so before anybody signs, and is not refused', () => {
  const form = (quorum: string) => {
    useApp.getState().keepFormationDraft({
      network: 'Testnet', signerId: me, name: 'Corner Bakery', quorum, approval: null,
      directors: [{ address: me, weight: '1' }, { address: `0x${'33'.repeat(20)}`, weight: '1' }],
    });
    return page();
  };
  const alone = form('1');
  expect(alone).toContain('Raise the votes needed if every payment should have a second signature.');
  expect(alone).toContain('data-testid="formation-request"');
  expect(form('2')).not.toContain('formation-sole-control');
  useApp.getState().keepFormationDraft(null);
});

test('a paid registration is named until the network confirms it', () => {
  const pending = {
    status: 'pending', request: { intentId: '0x0a', entities: [{ name: 'Corner Bakery' }] },
  } as unknown as PendingNumberedRegistration;
  expect(renderToStaticMarkup(<RegistrationsUnderWay records={[pending]} />)).toContain('Corner Bakery');
  expect(renderToStaticMarkup(<RegistrationsUnderWay records={[]} />)).toBe('');
});
