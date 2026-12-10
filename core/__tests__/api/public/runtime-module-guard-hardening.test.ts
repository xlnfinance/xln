import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isXLNModuleLoaded } from '../../../node/api/public/runtime-module-guard';

const REQUIRED_EXPORTS = [
  'main',
  'processRuntime',
  'registerRuntimePublishedCallback',
  'enqueueRuntimeInput',
  'extractEntityId',
  'parseReplicaKey',
  'getEntityShortId',
  'formatTokenAmount',
] as const;

const makeValidModule = (): Record<string, unknown> => {
  const mod: Record<string, unknown> = {};
  for (const name of REQUIRED_EXPORTS) {
    mod[name] = () => {};
  }
  return mod;
};

describe('isXLNModuleLoaded hardening', () => {
  it('accepts plain objects and null-prototype module namespace objects with all own function exports', () => {
    assert.equal(isXLNModuleLoaded(makeValidModule()), true);
    const ns = Object.assign(Object.create(null), makeValidModule());
    assert.equal(isXLNModuleLoaded(ns), true);
  });

  it('rejects arrays even when all required function properties are attached', () => {
    const arr = Object.assign([] as unknown[], makeValidModule());
    assert.equal(isXLNModuleLoaded(arr), false);
  });

  it('rejects prototype-inherited bootstrap functions', () => {
    const inherited = Object.create(makeValidModule());
    assert.equal(isXLNModuleLoaded(inherited), false);
  });

  it('fails closed without throwing on throwing getters or hostile proxies', () => {
    const throwingGetter = makeValidModule();
    Object.defineProperty(throwingGetter, 'main', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(isXLNModuleLoaded(throwingGetter), false);

    const hostileProxy = new Proxy({}, {
      getOwnPropertyDescriptor() {
        throw new Error('trap boom');
      },
    });
    assert.equal(isXLNModuleLoaded(hostileProxy), false);
  });

  it('rejects null, primitives, and partial modules', () => {
    assert.equal(isXLNModuleLoaded(null), false);
    assert.equal(isXLNModuleLoaded(undefined), false);
    assert.equal(isXLNModuleLoaded('xln'), false);
    const partial = makeValidModule();
    delete partial['formatTokenAmount'];
    assert.equal(isXLNModuleLoaded(partial), false);
  });
});
