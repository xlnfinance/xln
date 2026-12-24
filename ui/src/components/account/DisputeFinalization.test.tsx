import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DisputeFinalization } from './DisputeFinalization';

const deadline = 1_800_000_000;
const render = (reason: string | null, finalizationReady = true, finalizeQueued = false, waitsUntil: number | null = null) =>
  renderToStaticMarkup(<DisputeFinalization dispute={{ timeout: deadline, finalizeQueued }}
    commandReady={reason === null} commandReadyReason={reason} waitsUntil={waitsUntil} finalizationReady={finalizationReady}
    busy={false} onFinalize={() => { throw new Error('Unexpected submission during render'); }} />);

test('a history pause keeps the recorded deadline, disables finalization and preserves an already queued status', () => {
  const paused = render('j-catchup');
  expect(paused).toContain('Recorded challenge deadline · ' + new Date(deadline * 1000).toLocaleString());
  expect(paused).toContain('paused until it verifies the network history');
  expect(paused).toContain('already submitted to the network may still confirm');
  expect(paused).not.toContain('can attempt finalization');
  expect(paused).toMatch(/<button[^>]*disabled=""[^>]*>Wallet commands paused<\/button>/);
  expect(render('j-catchup', false, true)).toMatch(/<button[^>]*disabled=""[^>]*>Finalize already queued<\/button>/);
  expect(render('persistence-fenced')).toContain('paused until wallet commands resume');
});

test('a ready wallet explains gas and offers finalization only after the challenge window', () => {
  const ready = render(null);
  expect(ready).toContain('funded for gas so it can attempt finalization');
  expect(ready).not.toContain('paused');
  expect(ready).toContain('>Queue dispute finalize</button>');
  expect(ready).not.toContain('disabled=');
  expect(render(null, false)).toMatch(/<button[^>]*disabled=""[^>]*>Waiting for challenge window<\/button>/);
});

test('after the window a starter that must wait longer reads until when, and cannot press the button', () => {
  const opensAt = (deadline + 86_400) * 1000;
  const waiting = render(null, false, false, opensAt);
  expect(waiting).toContain('You can finalize');
  expect(waiting).toContain(new Date(opensAt).toLocaleString());
  expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>Waiting for the contract<\/button>/);
  expect(render(null)).not.toContain('dispute-waits-until');
});
