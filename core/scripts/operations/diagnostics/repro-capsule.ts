/**
 * Offline Account WAL repro pointer inspector.
 * Usage: bun core/scripts/operations/diagnostics/repro-capsule.ts <path-to-pointer.json>
 * Strict safety: untrusted-input size cap, zero network, zero RPC, zero signing.
 */
import { readFileSync, statSync } from 'node:fs';
import {
  FLIGHT_RECORDER_MAX_BYTES,
  decodeAccountWalReproPointer,
} from '../../../support/diagnostics/flight-recorder';
import { safeStringify } from '../../../protocol/serialization';
import { getPerfMs } from '../../../support/time';

const targetPath = process.argv[2];
if (!targetPath) {
  console.error('Usage: bun run repro <pointer-path.json>');
  process.exit(1);
}

const stats = statSync(targetPath);
if (stats.size > FLIGHT_RECORDER_MAX_BYTES) {
  console.error(`FLIGHT_RECORDER_POINTER_TOO_LARGE:${stats.size}`);
  process.exit(1);
}

const t0 = getPerfMs();
const pointer = decodeAccountWalReproPointer(readFileSync(targetPath, 'utf8'));
const elapsedMs = getPerfMs() - t0;

console.log(safeStringify({
  ok: true,
  decodeMs: Number(elapsedMs.toFixed(3)),
  pointer,
}, 2));
