import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  equalSecret,
  isOperatorRequest,
  loadOrCreateOperatorToken,
  operatorPreflightResponse,
  readBearer,
} from '../../../node/orchestrator/hub/operator-access';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('operator-access hardening', () => {
  it('closes empty-secret and non-string/array coercion bypasses in equalSecret', () => {
    assert.equal(equalSecret('', ''), false);
    assert.equal(equalSecret('', 'a'.repeat(32)), false);
    assert.equal(equalSecret('a'.repeat(32), ''), false);
    assert.equal(equalSecret([97, 98] as unknown as string, 'ab'), false);
    assert.equal(equalSecret(null as unknown as string, 'ab'), false);
    assert.equal(equalSecret(Symbol('tok') as unknown as string, 'ab'), false);
    assert.equal(equalSecret('secret-token-value', 'secret-token-value'), true);
    assert.equal(equalSecret('secret-token-value', 'secret-token-valuX'), false);
  });

  it('rejects unauthenticated requests when operatorToken is empty or whitespace', () => {
    const req = new Request('https://xln.finance/api/runtime-import');
    assert.equal(isOperatorRequest(req, '203.0.113.5', ''), false);
    assert.equal(isOperatorRequest(req, '203.0.113.5', '   '), false);
    assert.equal(isOperatorRequest(req, '203.0.113.5', null as unknown as string), false);
    assert.equal(isOperatorRequest(null as unknown as Request, '127.0.0.1', 'a'.repeat(64)), false);
  });

  it('enforces strict boolean operatorAuthorized in operatorPreflightResponse', () => {
    const req = new Request('https://xln.finance/api/debug/dumps', { method: 'GET' });
    const url = new URL('https://xln.finance/api/debug/dumps');

    for (const spoofed of ['false', 'true', 1, {}, []]) {
      const resp = operatorPreflightResponse(req, url, spoofed as unknown as boolean);
      assert.equal(resp?.status, 403, `expected 403 for truthy non-boolean ${String(spoofed)}`);
    }

    assert.equal(operatorPreflightResponse(req, url, true), null);
    assert.equal(operatorPreflightResponse(null as unknown as Request, url, true)?.status, 403);
  });

  it('rejects malformed, multi-part, or control-character bearer headers in readBearer', () => {
    assert.equal(readBearer(null as unknown as Request), '');
    assert.equal(
      readBearer(new Request('https://xln.finance/api', { headers: { authorization: 'Bearer tok1 tok2' } })),
      '',
    );
    assert.equal(
      readBearer(new Request('https://xln.finance/api', { headers: { authorization: 'Bearer valid_token_123' } })),
      'valid_token_123',
    );
  });

  it('rejects non-string configuredToken, empty path, and symlinked token files in loadOrCreateOperatorToken', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-op-hardening-'));
    tempDirs.push(dir);
    const realFile = join(dir, 'real-token');
    const linkFile = join(dir, 'link-token');
    writeFileSync(realFile, `${'b'.repeat(64)}\n`, { mode: 0o600 });
    symlinkSync(realFile, linkFile);

    assert.throws(() => loadOrCreateOperatorToken('', 'a'.repeat(64)), /ORCHESTRATOR_OPERATOR_TOKEN_PATH_INVALID/);
    assert.throws(
      () => loadOrCreateOperatorToken(join(dir, 'tok'), Symbol('s') as unknown as string),
      /ORCHESTRATOR_OPERATOR_TOKEN_INVALID/,
    );
    assert.throws(
      () => loadOrCreateOperatorToken(join(dir, 'tok'), 12345 as unknown as string),
      /ORCHESTRATOR_OPERATOR_TOKEN_INVALID/,
    );
    assert.throws(() => loadOrCreateOperatorToken(linkFile), /ORCHESTRATOR_OPERATOR_TOKEN_FILE_INVALID/);
  });

  it('generates and reloads valid operator tokens cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-op-hardening-ok-'));
    tempDirs.push(dir);
    const tokenPath = join(dir, 'operator-token');
    const first = loadOrCreateOperatorToken(tokenPath);
    const second = loadOrCreateOperatorToken(tokenPath);
    assert.equal(first.length, 64);
    assert.equal(second, first);
  });
});
