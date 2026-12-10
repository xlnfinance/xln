import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cliDomainError,
  cliPasswordError,
  fitTerminal,
  publicErrorMessage,
} from '../src/cli/policy';

test('publicErrorMessage does not leak Object.prototype properties on prototype-key unknownCode', () => {
  assert.equal(publicErrorMessage(new Error('other'), 'toString'), 'toString');
  assert.equal(publicErrorMessage(new Error('other'), 'constructor'), 'constructor');
  assert.equal(publicErrorMessage(new Error('other'), 'hasOwnProperty'), 'hasOwnProperty');
});

test('fitTerminal returns empty string for non-positive or non-finite widths instead of slicing from end', () => {
  assert.equal(fitTerminal('hello world', 0), '');
  assert.equal(fitTerminal('hello world', -5), '');
  assert.equal(fitTerminal('hello world', Number.NaN), '');
  assert.equal(fitTerminal('hello world', 5), 'hell…');
  assert.equal(fitTerminal('hi', 5), 'hi');
});

test('cliPasswordError enforces strict boolean allowShort and string passphrase', () => {
  const err1 = cliPasswordError('short', 'false' as unknown as boolean);
  assert.ok(err1 && err1.startsWith('BRAINVAULT_PASSPHRASE_TOO_SHORT:'));
  const err2 = cliPasswordError(null as unknown as string, false);
  assert.ok(err2 && err2.startsWith('BRAINVAULT_PASSPHRASE_INVALID:'));
  assert.equal(cliPasswordError('short', true), undefined);
  assert.equal(cliPasswordError('longenough123', false), undefined);
});

test('cliDomainError rejects non-string and control-character domains', () => {
  assert.ok(cliDomainError('example\x1b[31m.com'));
  assert.ok(cliDomainError(null as unknown as string));
  assert.equal(cliDomainError('example.com'), undefined);
});
