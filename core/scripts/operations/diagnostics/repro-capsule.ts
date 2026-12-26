/**
 * Offline Account repro capsule inspector/verifier (Quorum Item 3).
 * Usage: bun core/scripts/operations/diagnostics/repro-capsule.ts <path-to-capsule.json>
 * Strict safety: untrusted-input size cap, zero network, zero RPC, zero signing.
 */
import { readFileSync, statSync } from 'node:fs';
import {
  FLIGHT_RECORDER_MAX_BYTES,
  buildRedactedDiagnosticSummary,
  decodeAccountReproCapsule,
} from '../../../support/diagnostics/flight-recorder';
import { safeStringify } from '../../../protocol/serialization';
import { getPerfMs } from '../../../support/time';

const targetPath = process.argv[2];
if (!targetPath) {
  console.error('Usage: bun run repro <capsule-path.json>');
  process.exit(1);
}

const stats = statSync(targetPath);
if (stats.size > FLIGHT_RECORDER_MAX_BYTES) {
  console.error(`FLIGHT_RECORDER_CAPSULE_TOO_LARGE:${stats.size}`);
  process.exit(1);
}

const t0 = getPerfMs();
const raw = readFileSync(targetPath, 'utf8');
const capsule = decodeAccountReproCapsule(raw);
const summary = buildRedactedDiagnosticSummary(capsule);
const elapsedMs = getPerfMs() - t0;

console.log(safeStringify({
  ok: true,
  decodeMs: Number(elapsedMs.toFixed(3)),
  capsuleReplayable: capsule.replayable,
  walRef: capsule.walRef ?? null,
  summary,
  preStateBytes: Buffer.byteLength(capsule.preStateJson, 'utf8'),
  txsBytes: Buffer.byteLength(capsule.txsJson, 'utf8'),
}, 2));
