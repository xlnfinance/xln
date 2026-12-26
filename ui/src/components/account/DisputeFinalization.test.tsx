import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoment } from '../../runtime/format';
import { DisputeFinalization } from './DisputeFinalization';

const deadline = 1_800_000_000;
const render = (reason: string | null, finalizationReady = true, finalizeQueued = false, waitsUntil: number | null = null, awaited?: Parameters<typeof DisputeFinalization>[0]['awaited']) =>
  renderToStaticMarkup(<DisputeFinalization dispute={{ timeout: deadline, finalizeQueued }}
    commandReady={reason === null} commandReadyReason={reason} waitsUntil={waitsUntil} awaited={awaited} isOver={finalizationReady || waitsUntil !== null} finalizationReady={finalizationReady}
    busy={false} onFinalize={() => { throw new Error('Unexpected submission during render'); }} />);

test('a history pause keeps the recorded deadline, disables finalization and preserves an already queued status', () => {
  const paused = render('j-catchup');
  expect(paused).toContain('The time to answer ended · ' + formatMoment(deadline * 1000));
  expect(paused).toContain('paused until it has checked the network history');
  expect(paused).toContain('already sent may still confirm');
  expect(paused).not.toContain('end the dispute by itself');
  expect(paused).toMatch(/<button[^>]*disabled=""[^>]*>The wallet is paused<\/button>/);
  expect(render('j-catchup', false, true)).toMatch(/<button[^>]*disabled=""[^>]*>Already in your batch<\/button>/);
  expect(render('persistence-fenced')).toContain('paused until the wallet accepts commands again');
});

test('a ready wallet explains gas and offers finalization only after the challenge window', () => {
  const ready = render(null);
  expect(ready).toContain('You can close the wallet now.');
  expect(ready).toContain('with money for the network fee');
  expect(ready).toContain('watchtower');
  expect(ready).not.toContain('paused');
  expect(ready).toContain('>End the dispute</button>');
  expect(ready).not.toContain('disabled=');
  expect(render(null, false)).toContain('The time to answer ends · ');
  expect(render(null, false)).toMatch(/<button[^>]*disabled=""[^>]*>The time to answer is running<\/button>/);
});

test('after the window a starter that must wait longer reads until when, and cannot press the button', () => {
  const opensAt = (deadline + 86_400) * 1000;
  const waiting = render(null, false, false, opensAt);
  expect(waiting).toContain('You can end it from');
  expect(waiting).toContain(formatMoment(opensAt));
  expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>The contract waits longer<\/button>/);
  expect(render(null)).not.toContain('dispute-waits-until');
});

test('an end that waits for a swap says so on the dispute, and that a network does not give the result', () => {
  const awaited = { hubId: '0x11', message: 'DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:swap' };
  const waits = render(null, true, false, null, awaited);
  expect(waits).toContain('so its end waits');
  expect(waits).not.toContain('one of them did not give it');
  const unread = render(null, true, false, null, { ...awaited, unread: 'REVEAL_CARRIER_FINAL_BLOCK_UNREAD:REVEAL_CARRIER_BLOCK_UNKNOWN:7' });
  expect(unread).toContain('so its end waits');
  expect(unread.match(/<details>/g)).toHaveLength(1);
  expect(unread).toContain('REVEAL_CARRIER_BLOCK_UNKNOWN:7');
  // The reason stands first, before the general sentences.
  expect(unread.indexOf('so its end waits')).toBeLessThan(unread.indexOf('The time to answer'));
  expect(unread).toContain('choose another node for that network in Settings');
  expect(render(null)).not.toContain('dispute-awaits-swap');
});
