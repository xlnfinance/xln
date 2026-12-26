import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoment } from '../../runtime/format';
import { DisputeFinalization } from './DisputeFinalization';

const deadline = 1_800_000_000;
const render = (
  reason: string | null,
  finalizationReady = true,
  finalizeQueued = false,
  waitsUntil: number | null = null,
  awaited?: Parameters<typeof DisputeFinalization>[0]['awaited'],
  options?: { startedByUs?: boolean; hasOpenClauses?: boolean; isOver?: boolean; mustKeepOpenForSwap?: boolean },
) =>
  renderToStaticMarkup(
    <DisputeFinalization
      dispute={{ timeout: deadline, finalizeQueued, startedByUs: options?.startedByUs ?? true }}
      hasOpenClauses={options?.hasOpenClauses ?? false}
      mustKeepOpenForSwap={options?.mustKeepOpenForSwap ?? false}
      commandReady={reason === null}
      commandReadyReason={reason}
      waitsUntil={waitsUntil}
      awaited={awaited}
      isOver={options?.isOver ?? (finalizationReady || waitsUntil !== null)}
      finalizationReady={finalizationReady}
      busy={false}
      onFinalize={() => { throw new Error('Unexpected submission during render'); }}
    />,
  );

test('a history pause keeps the recorded deadline, disables finalization and preserves an already queued status', () => {
  const paused = render('j-catchup');
  expect(paused).toContain('The time to answer ended · ' + formatMoment(deadline * 1000));
  expect(paused).toContain('paused until it has checked the Jurisdiction history');
  expect(paused).toContain('already sent may still confirm');
  expect(paused).not.toContain('end the dispute by itself');
  expect(paused).toMatch(/<button[^>]*disabled=""[^>]*>The wallet is paused<\/button>/);
  expect(render('j-catchup', false, true)).toMatch(/<button[^>]*disabled=""[^>]*>Already in your batch<\/button>/);
  expect(render('persistence-fenced')).toContain('paused until the wallet accepts commands again');
});

test('close-wallet advice appears only when safe: own dispute, no open clauses, no awaited swap, before deadline', () => {
  const safeWaiting = render(null, false, false, null, undefined, { startedByUs: true, hasOpenClauses: false, isOver: false });
  expect(safeWaiting).toContain('You can close the wallet now.');
  expect(safeWaiting).toContain(formatMoment(deadline * 1000));
  expect(safeWaiting).not.toContain('watchtower');
  expect(safeWaiting).toMatch(/<button[^>]*disabled=""[^>]*>The time to answer is running<\/button>/);

  const counterpartyStarted = render(null, false, false, null, undefined, { startedByUs: false, hasOpenClauses: false, isOver: false });
  expect(counterpartyStarted).not.toContain('You can close the wallet now');
  expect(counterpartyStarted).toContain('Keep this wallet open and online');

  const openClauses = render(null, false, false, null, undefined, { startedByUs: true, hasOpenClauses: true, isOver: false });
  expect(openClauses).not.toContain('You can close the wallet now');
  expect(openClauses).toContain('Keep this wallet open and online');

  const readyNow = render(null, true, false, null, undefined, { startedByUs: true, hasOpenClauses: false, isOver: true });
  expect(readyNow).not.toContain('You can close the wallet now');
  expect(readyNow).toContain('End the dispute now with money for the Jurisdiction fee');
  expect(readyNow).toContain('>End the dispute</button>');
  expect(readyNow).not.toContain('disabled=');
});

test('after the window a starter that must wait longer reads until when, and cannot press the button', () => {
  const opensAt = (deadline + 86_400) * 1000;
  const waiting = render(null, false, false, opensAt);
  expect(waiting).toContain('You can end it from');
  expect(waiting).toContain(formatMoment(opensAt));
  expect(waiting).toContain(`You can close the wallet until ${formatMoment(opensAt)}.`);
  expect(waiting).not.toContain(`Open it after ${formatMoment(deadline * 1000)}`);
  expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>The contract waits longer<\/button>/);
  const peerWaits = render(null, false, false, opensAt, undefined, { startedByUs: false });
  expect(peerWaits).not.toContain('You can close the wallet');
  expect(peerWaits).toContain('Keep this wallet open and online');
  expect(render(null)).not.toContain('dispute-waits-until');
});

test('an end that waits for a swap says so on the dispute, and never suggests closing the wallet', () => {
  const awaited = { hubId: '0x11', message: 'DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:swap' };
  const waits = render(null, true, false, null, awaited);
  expect(waits).toContain('so its end waits');
  expect(waits).not.toContain('one of them did not give it');
  expect(waits).not.toContain('You can close the wallet');
  expect(waits).toContain('Keep this wallet open and online');
  const unread = render(null, true, false, null, { ...awaited, unread: 'REVEAL_CARRIER_FINAL_BLOCK_UNREAD:REVEAL_CARRIER_BLOCK_UNKNOWN:7' });
  expect(unread).toContain('so its end waits');
  expect(unread.match(/<details>/g)).toHaveLength(1);
  expect(unread).toContain('REVEAL_CARRIER_BLOCK_UNKNOWN:7');
  // The reason stands first, before the general sentences.
  expect(unread.indexOf('so its end waits')).toBeLessThan(unread.indexOf('The time to answer'));
  expect(unread).toContain('choose another node for that network in Settings');
  expect(render(null)).not.toContain('dispute-awaits-swap');

  const queuedReady = render(null, true, true, null, undefined, { startedByUs: true, hasOpenClauses: false, isOver: true });
  expect(queuedReady).toContain('already queued in your J-batch');
  expect(queuedReady).not.toContain('End the dispute now');
  expect(queuedReady).not.toContain('Sign it in your J-batch');
  expect(queuedReady).toMatch(/<button[^>]*disabled=""[^>]*>Already in your batch<\/button>/);

  const hiddenSwapWait = render(null, false, false, null, undefined, { startedByUs: true, hasOpenClauses: false, isOver: false, mustKeepOpenForSwap: true });
  expect(hiddenSwapWait).not.toContain('You can close the wallet');
  expect(hiddenSwapWait).toContain('Keep this wallet open and online');
});
