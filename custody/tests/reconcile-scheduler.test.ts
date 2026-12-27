import { describe, expect, test } from 'bun:test';
import { Bridge } from '../bridge/bridge-api';
import { createReconcileScheduler, type ReconcileHealthStatus } from '../reconcile-scheduler';
import { CustodyStore } from '../store';

describe('custody reconcile scheduler', () => {
  test('passes on clean ledger, alerts on balance mismatch, recovers, and stops cleanly', async () => {
    const store = new CustodyStore(':memory:');
    try {
      new Bridge(store, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/');
      const alerts: ReconcileHealthStatus[] = [];
      let tick = 1_000;
      const scheduler = createReconcileScheduler({
        db: store.db,
        intervalMs: 25,
        onAlert: status => alerts.push(status),
        now: () => ++tick,
      });

      expect(scheduler.status()).toEqual({ ok: false, checkedAt: 0, error: 'NOT_CHECKED' });
      const initial = scheduler.start();
      expect(initial.ok).toBe(true);
      expect(initial.error).toBeNull();
      expect(initial.checkedAt).toBe(1_001);
      expect(alerts).toHaveLength(0);

      // Inject an unbacked balance row -> conservation check fails and alerts once until state changes.
      store.db.run("INSERT INTO balances(user_id,token_id,amount_minor,updated_at) VALUES('usr_corrupt',1,'500',1)");
      const broken = scheduler.runOnce();
      expect(broken.ok).toBe(false);
      expect(broken.error).toContain('ASSET_CONSERVATION_MISMATCH');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual(broken);
      expect(scheduler.status()).toEqual(broken);
      scheduler.runOnce();
      expect(alerts).toHaveLength(1);

      // Restoring consistency flips status back to ok on the next check.
      store.db.run("DELETE FROM balances WHERE user_id='usr_corrupt'");
      const recovered = scheduler.runOnce();
      expect(recovered.ok).toBe(true);
      expect(recovered.error).toBeNull();
      expect(alerts).toHaveLength(1);

      // Stop cancels future runs.
      scheduler.stop();
      const stoppedAt = scheduler.status().checkedAt;
      await Bun.sleep(60);
      expect(scheduler.status().checkedAt).toBe(stoppedAt);
    } finally {
      store.close();
    }
  });

  test('alerts with UNRESOLVED_WITHDRAWALS when reconcile returns ok:false', () => {
    const store = new CustodyStore(':memory:');
    try {
      const alerts: ReconcileHealthStatus[] = [];
      const scheduler = createReconcileScheduler({
        db: store.db,
        runReconcile: () => ({ ok: false }),
        onAlert: status => alerts.push(status),
        now: () => 42,
      });
      const result = scheduler.runOnce();
      expect(result).toEqual({ ok: false, checkedAt: 42, error: 'UNRESOLVED_WITHDRAWALS' });
      expect(alerts).toEqual([result]);
    } finally {
      store.close();
    }
  });

  test('rejects non-positive intervalMs', () => {
    const store = new CustodyStore(':memory:');
    try {
      expect(() =>
        createReconcileScheduler({
          db: store.db,
          intervalMs: 0,
          onAlert: () => {},
        }),
      ).toThrow('CUSTODY_RECONCILE_INTERVAL_INVALID');
    } finally {
      store.close();
    }
  });
});
