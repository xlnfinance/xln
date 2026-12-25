import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';

test('CLI payment success is explicitly queued command acceptance', () => {
  const pay = readFileSync(new URL('../../lib/actions/pay.ts', import.meta.url), 'utf8');
  const session = readFileSync(new URL('../../lib/session.ts', import.meta.url), 'utf8');
  const operations = readFileSync(new URL('../../lib/actions/operations.ts', import.meta.url), 'utf8');

  expect(pay).toContain("submitQueued(session.env, input, 'payment'");
  const queuedBody = session.slice(
    session.indexOf('export const submitQueued'),
    session.indexOf('\n};', session.indexOf('export const submitQueued')) + 3,
  );
  expect(queuedBody).toContain('waitForRuntimeInputCommitted');
  expect(queuedBody).not.toContain('waitForRuntimeWorkDrained');
  expect(pay).not.toContain('() => true');
  expect(operations).toContain("status: 'queued'");
  expect(operations).toContain("evidence: 'runtime-input-committed'");
  expect(operations).toContain('Payment queued');
  expect(operations).not.toContain('Payment delivered');
});

test('noninteractive onboarding consumes the trusted passphrase environment instead of stdin', () => {
  const commands = readFileSync(new URL('../../commands/index.ts', import.meta.url), 'utf8');
  expect(commands).toContain('const configuredPassphrase = resolvePassphrase()');
  expect(commands).toContain("const passphrase = configuredPassphrase || await ask('Encrypt wallet with passphrase: ', true)");
  expect(commands).toContain('if (!configuredPassphrase)');
});
