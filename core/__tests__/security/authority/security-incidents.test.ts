import { describe, expect, test } from 'bun:test';

import {
  MAX_RUNTIME_SECURITY_INCIDENTS,
  buildRuntimeSecurityIncidentId,
  readRuntimeSecurityIncidentTelemetry,
  recordRuntimeSecurityIncident,
} from '../../../runtime/observability/security-incidents';
import { keccak256, toUtf8Bytes } from 'ethers';
import { crossJRejectedCohortEntityScope, recordRejectedAtomicCrossJInputs } from '../../../runtime/frame/cross-j/evidence';
import { createEmptyEnv } from '../../../runtime';
import { buildDurableRuntimeMachineSnapshot, restoreDurableRuntimeSnapshot } from '../../../node/storage/wal/snapshot';
import { validateDurableRuntimeMachineSnapshot } from '../../../node/storage/wal/runtime-machine-schema';

const incident = {
  domain: 'cross-j' as const,
  code: 'CROSS_J_FILL_ACK_TTL_EXPIRED',
  source: 'local-consensus' as const,
  severity: 'critical' as const,
  summary: 'Committed sibling fill acknowledgement is unmatched',
  entityId: '0xentity',
  accountId: '0xaccount',
  offerId: 'offer-1',
  routeHash: '0xroute',
};

describe('runtime security incidents', () => {
  test('deduplicates one deterministic cross-j incident', () => {
    const env = createEmptyEnv('security-incident-lifecycle');
    let activeLogCount = 0;
    env.error = () => {
      activeLogCount += 1;
    };
    env.state.timestamp = 100;

    recordRuntimeSecurityIncident(env, incident);
    env.state.timestamp = 110;
    recordRuntimeSecurityIncident(env, incident);

    const id = buildRuntimeSecurityIncidentId(incident);
    expect(env.infrastructure?.securityIncidents?.size).toBe(1);
    expect(env.infrastructure?.securityIncidents?.get(id)).toMatchObject({
      status: 'active',
      firstSeenAt: 100,
      lastSeenAt: 110,
      occurrences: 2,
    });
    expect(activeLogCount).toBe(1);
  });

  test('bounds incident memory and aggregates overflow without throwing', () => {
    const env = createEmptyEnv('security-incident-capacity');
    env.error = () => undefined;
    env.state.timestamp = 100;
    for (let index = 0; index < MAX_RUNTIME_SECURITY_INCIDENTS + 20; index += 1) {
      recordRuntimeSecurityIncident(env, {
        ...incident,
        offerId: `offer-${index}`,
      });
    }

    expect(env.infrastructure?.securityIncidents?.size).toBe(MAX_RUNTIME_SECURITY_INCIDENTS);
    expect(env.infrastructure?.securityIncidents?.get('cross-j:incident-capacity')).toMatchObject({
      status: 'active',
      code: 'SECURITY_INCIDENT_CAPACITY_REACHED',
      occurrences: 21,
    });
  });

  test('keeps rejected-input telemetry outside the durable Runtime machine', () => {
    const env = createEmptyEnv('security-incident-durable-source');
    env.error = () => undefined;
    env.state.timestamp = 500;
    recordRuntimeSecurityIncident(env, incident);

    const snapshot = buildDurableRuntimeMachineSnapshot(env);
    expect(() => validateDurableRuntimeMachineSnapshot(snapshot, 'SECURITY_TEST')).not.toThrow();
    expect(JSON.stringify(snapshot)).not.toContain('securityIncidents');
    const restored = createEmptyEnv('security-incident-durable-target');
    restoreDurableRuntimeSnapshot(restored, snapshot);
    expect(restored.infrastructure?.securityIncidents).toBeUndefined();
  });

  test('isolates rejected cross-j incidents by cohort Entity scope while redacting telemetry IDs', () => {
    const env = createEmptyEnv('security-incident-crossj-scope');
    env.error = () => undefined;
    env.state.timestamp = 200;

    recordRejectedAtomicCrossJInputs(env, 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH', 'pair A', 'critical', '0x11:0x22');
    env.state.timestamp = 210;
    recordRejectedAtomicCrossJInputs(env, 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH', 'pair A repeat', 'critical', '0x11:0x22');
    env.state.timestamp = 220;
    recordRejectedAtomicCrossJInputs(env, 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH', 'pair B', 'critical', '0x33:0x44');

    const map = env.infrastructure?.securityIncidents;
    expect(map?.size).toBe(2);
    const pairAId = buildRuntimeSecurityIncidentId({
      domain: 'cross-j',
      code: 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH',
      source: 'remote-ingress',
      severity: 'critical',
      summary: 'pair A',
      entityId: '0x11:0x22',
    });
    expect(map?.get(pairAId)?.occurrences).toBe(2);
    const telemetry = readRuntimeSecurityIncidentTelemetry(env);
    expect(telemetry).toHaveLength(2);
    expect(safeTelemetryIds(telemetry)).not.toContain('0x11');
    expect(safeTelemetryIds(telemetry)).not.toContain('0x33');
    expect(crossJRejectedCohortEntityScope([' 0xBB ', '0xaa', '0xAA', ''])).toBe('0xaa:0xbb');
    expect(crossJRejectedCohortEntityScope(['0x33', '0x11', '0x22'])).toBe(
      keccak256(toUtf8Bytes('0x11:0x22:0x33')).toLowerCase(),
    );
  });
});

const safeTelemetryIds = (rows: ReturnType<typeof readRuntimeSecurityIncidentTelemetry>): string =>
  rows.map(row => row.id).join(',');
