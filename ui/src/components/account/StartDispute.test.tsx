import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { deriveDelta } from '@xln/core/account/utils';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { AccountView, WalletView } from '../../runtime/views';

const ensureDom = () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['window'] ??= globalThis;
  g['document'] ??= { querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
};

const NOW = Date.UTC(2026, 11, 25, 12);
const HUB = `0x${'db'.repeat(32)}`;
const ME = `0x${'11'.repeat(32)}`;

const account = (doc: object = {}, dispute: AccountView['dispute'] = 'none'): AccountView =>
  ({
    counterpartyId: HUB, label: 'Hub 1', isHub: true, isLeft: true, dispute, disputed: dispute !== 'none', settlement: 'none', frameHeight: 7,
    tokens: [{ tokenId: 1, signed: 140_000_000n, derived: deriveDelta({ tokenId: 1, collateral: 40_000_000n, ondelta: 40_000_000n, offdelta: 100_000_000n,
      leftCreditLimit: 0n, rightCreditLimit: 100_000_000n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n }, true) }],
    doc: {
      status: 'active', currentFrameHanko: '0x01', counterpartyFrameHanko: '0x02', counterpartyDisputeProofHanko: '0x03',
      state: { leftEntity: ME, rightEntity: HUB, disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 } },
      ...doc,
    },
  }) as unknown as AccountView;

const enoughGas = { native: 10n ** 16n, needed: 2n * 10n ** 15n, sponsored: false, awaitedEnds: [] as { hubId: string; message: string }[] };

const render = async (shown: AccountView, gas = enoughGas, core: object = {}): Promise<string> => {
  ensureDom();
  const [{ StartDisputeCard }, { useApp }] = await Promise.all([import('./StartDispute'), import('../../runtime/store')]);
  Object.assign(useApp.getInitialState(), { commandReady: true });
  useApp.setState({ tokenCatalog: [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }] });
  const wallet = {
    entityId: ME, jurisdiction: 'Testnet', accounts: [shown], loading: false,
    frame: { activeEntity: { core: { timestamp: NOW, config: { jurisdiction: { chainId: 31337 } }, ...core } } },
  } as unknown as WalletView;
  return renderToStaticMarkup(<MemoryRouter><StartDisputeCard wallet={wallet} gas={gas} now={NOW} onOpen={() => {}} onCover={() => {}} /></MemoryRouter>);
};
const button = (html: string) => html.match(/<button[^>]*data-testid="dispute-open"[^>]*>(?:<svg.*?<\/svg>)?([^<]*)</);

test('a row says what is at stake, who signed, how long an answer is possible, and offers the button', async () => {
  const html = await render(account());
  for (const words of ['Hub 1', 'Testnet', '$100.00', 'Unsecured', '$40.00', 'Collateralized', 'you owe', 'Signed by both', 'you can start alone', 'a dispute can be answered for 2 days (agreed: 1 day theirs, 1 day yours)'])
    expect(html).toContain(words);
  // Court.sol takes an answer until the start plus both signed times, so nobody has only the own part.
  expect(html).toContain('the other side has 2 days to answer, and then the');
  expect(html).toContain('paid only from what they have in Reserve, and the rest stays their debt to you');
  expect(html).toContain(`href="/accounts/${HUB}"`);
  expect(button(html)?.[1]).toBe('Start a dispute');
  expect(html).not.toContain('dispute-hurdle');
});

test('unsecured money with a hub offers collateral first, and nothing else offers it', async () => {
  const html = await render(account());
  expect(html).toContain('locks its own money for what it owes you, for a fee, and this Account stays open');
  expect(html.indexOf('data-testid="dispute-cover"')).toBeGreaterThan(0);
  expect(html.indexOf('data-testid="dispute-cover"')).toBeLessThan(html.indexOf('data-testid="dispute-open"'));
  const without = [
    { ...account(), isHub: false },
    account({ activeDispute: { observedOnChain: false } }, 'queued'),
    { ...account(), tokens: [] },
  ];
  for (const shown of without) expect(await render(shown)).not.toContain('data-testid="dispute-cover"');
});

test('when a dispute cannot start now the row says why, how to change it, and keeps the button', async () => {
  const poor = await render(account(), { ...enoughGas, native: 0n, needed: 2n * 10n ** 15n, sponsored: false });
  expect(poor).toContain('0.002 ETH');
  expect(poor).toContain('href="/assets"');
  expect(button(poor)?.[1]).toBe('Start a dispute');
  // Another key pays for the batches of a test network, so an empty address holds nothing back.
  expect(await render(account(), { ...enoughGas, native: 0n, needed: 1n, sponsored: true })).not.toContain('dispute-hurdle');
  const unsigned = await render(account({ counterpartyDisputeProofHanko: undefined }));
  expect(unsigned).toContain('Hub 1 has not signed the proof that a dispute needs yet');
  expect(unsigned).not.toContain('you can start alone');
  expect(button(unsigned)?.[1]).toBe('Start a dispute');
});

test('a running dispute names its phase and the time left, and the button leads to it', async () => {
  const active = (seconds: number) =>
    account({ activeDispute: { observedOnChain: true, startedByLeft: true, disputeTimeout: NOW / 1_000 + seconds } }, 'active');
  const open = await render(active(83_520));
  expect(open).toContain('started by you');
  expect(open).toContain('23 h 12 min left');
  expect(button(open)?.[1]).toBe('Open the dispute');
  expect(await render(active(-60))).toContain('you can end it now');
  const waits = await render(active(-60), { ...enoughGas, awaitedEnds: [{ hubId: HUB, message: 'waits' }] });
  expect(waits).toContain('its end waits for the result of a swap');
  expect(waits).not.toContain('you can end it now');
  const queued = account({ activeDispute: { observedOnChain: false } }, 'queued');
  expect(await render(queued, enoughGas, { jBatchState: { batch: { disputeStarts: [{ counterentity: HUB }] } } })).toContain('waits in your J-batch');
  const closed = await render(account({ status: 'disputed' }, 'closed'));
  expect(closed).toContain('Closed for good after a dispute');
  expect(button(closed)).toBeNull();
});
