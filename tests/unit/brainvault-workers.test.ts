import { describe, expect, test } from 'bun:test';

import {
  computeBrainVaultWorkerCap,
  isBrainVaultWasmMemoryError,
  nextBrainVaultWorkerCapAfterFailure,
  readBrainVaultDevice,
} from '../../frontend/src/lib/brainvault/workers';

describe('BrainVault worker sizing', () => {
  test('does not map 32 CPU cores to 32 browser Wasm workers', () => {
    expect(computeBrainVaultWorkerCap({
      hardwareConcurrency: 32,
      deviceMemoryGB: 8,
      shardMemoryMB: 256,
      isWebKit: false,
    })).toBe(5);
  });

  test('sizes a phone by the memory it reports, and an iPhone, which reports none, by the smallest', () => {
    const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
    const capOn = (device: object) => {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { hardwareConcurrency: 8, ...device } });
      return computeBrainVaultWorkerCap({ ...readBrainVaultDevice(), shardMemoryMB: 256 });
    };
    try {
      expect(capOn({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15' })).toBe(1);
      expect(capOn({ userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0', deviceMemory: 4 })).toBe(2);
      expect(capOn({ userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(5);
    } finally {
      Object.defineProperty(globalThis, 'navigator', own);
    }
  });

  test('honors a persisted lower cap after browser memory pressure', () => {
    expect(computeBrainVaultWorkerCap({
      hardwareConcurrency: 32,
      deviceMemoryGB: 64,
      shardMemoryMB: 256,
      isWebKit: false,
      storedCap: 2,
    })).toBe(2);
  });

  test('recognizes browser Wasm allocation failures', () => {
    expect(isBrainVaultWasmMemoryError('WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance')).toBe(true);
    expect(isBrainVaultWasmMemoryError('network disconnected')).toBe(false);
  });

  test('halves the cap after a memory failure', () => {
    expect(nextBrainVaultWorkerCapAfterFailure(10)).toBe(5);
    expect(nextBrainVaultWorkerCapAfterFailure(1)).toBe(1);
  });
});
