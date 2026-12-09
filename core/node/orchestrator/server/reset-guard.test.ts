import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertOrchestratorResetAllowed,
  ORCHESTRATOR_RESET_CONFIRMATION,
  OrchestratorResetRejectedError,
  type OrchestratorResetGuardConfig,
} from './reset-guard';

const makeReq = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/reset', { method: 'POST', headers });

describe('assertOrchestratorResetAllowed hardening', () => {
  test('rejects truthy non-boolean operatorAuthorized and resetAllowed', () => {
    const req = makeReq({ 'x-xln-reset-confirm': ORCHESTRATOR_RESET_CONFIRMATION });
    assert.throws(
      () => assertOrchestratorResetAllowed(req, null, {
        operatorAuthorized: 'false' as unknown as boolean,
        resetAllowed: true,
        bindHost: '127.0.0.1',
      }),
      (err: unknown) => err instanceof OrchestratorResetRejectedError && err.code === 'RESET_OPERATOR_AUTH_REQUIRED',
    );
    assert.throws(
      () => assertOrchestratorResetAllowed(req, null, {
        operatorAuthorized: true,
        resetAllowed: 1 as unknown as boolean,
        bindHost: '127.0.0.1',
      }),
      (err: unknown) => err instanceof OrchestratorResetRejectedError && err.code === 'RESET_DISABLED',
    );
  });

  test('recognizes unbracketed ::1 loopback bindHost without requiring resetToken', () => {
    const req = makeReq({ 'x-xln-reset-confirm': ORCHESTRATOR_RESET_CONFIRMATION });
    assert.doesNotThrow(() =>
      assertOrchestratorResetAllowed(req, null, {
        operatorAuthorized: true,
        resetAllowed: true,
        bindHost: '::1',
      }),
    );
  });

  test('rejects non-string resetToken and non-string bindHost safely without TypeError', () => {
    const req = makeReq({ 'x-xln-reset-confirm': ORCHESTRATOR_RESET_CONFIRMATION });
    assert.throws(
      () => assertOrchestratorResetAllowed(req, null, {
        operatorAuthorized: true,
        resetAllowed: true,
        bindHost: '127.0.0.1',
        resetToken: Symbol('tok') as unknown as string,
      }),
      (err: unknown) => err instanceof OrchestratorResetRejectedError && err.code === 'RESET_TOKEN_INVALID',
    );
    assert.throws(
      () => assertOrchestratorResetAllowed(req, null, {
        operatorAuthorized: true,
        resetAllowed: true,
        bindHost: Object.create(null) as unknown as string,
      }),
      (err: unknown) => err instanceof OrchestratorResetRejectedError && err.code === 'RESET_TOKEN_REQUIRED_FOR_PUBLIC_BIND',
    );
  });

  test('rejects null config cleanly with OrchestratorResetRejectedError', () => {
    const req = makeReq({ 'x-xln-reset-confirm': ORCHESTRATOR_RESET_CONFIRMATION });
    assert.throws(
      () => assertOrchestratorResetAllowed(req, null, null as unknown as OrchestratorResetGuardConfig),
      (err: unknown) => err instanceof OrchestratorResetRejectedError && err.status === 403,
    );
  });
});
