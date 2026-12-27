import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../bridge/bridge-api';
import { MARKETS } from '../bridge/markets';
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

  test('C2 R2: schedules quickCheck periodically, keeps failed quickCheck sticky, retries throwing onAlert, and enforces market sentinel', () => {
    const store = new CustodyStore(':memory:');
    const savedError = console.error;
    console.error = () => {};
    try {
      const seenQuickChecks: Array<boolean | undefined> = [];
      let alertCalls = 0;
      const scheduler = createReconcileScheduler({
        db: store.db,
        quickCheckEvery: 3,
        runReconcile: (_db, _reg, options) => {
          seenQuickChecks.push(options?.quickCheck);
          return { ok: false };
        },
        onAlert: () => {
          alertCalls += 1;
          if (alertCalls < 3) throw new Error('alert sink failed');
        },
        now: () => 100,
      });
      scheduler.runOnce(); // alert #1 throws -> retried
      scheduler.runOnce(); // alert #2 throws -> retried
      scheduler.runOnce(); // alert #3 succeeds -> deduplicated
      scheduler.runOnce(); // already delivered -> no alert
      expect(seenQuickChecks).toEqual([true, false, false, true]);
      expect(alertCalls).toBe(3);
      expect(scheduler.status()).toEqual({ ok: false, checkedAt: 100, error: 'UNRESOLVED_WITHDRAWALS' });

      // Failed quickCheck stays sticky until a checked run succeeds.
      const stickyChecks: Array<boolean | undefined> = [];
      let failOnce = true;
      const sticky = createReconcileScheduler({
        db: store.db,
        quickCheckEvery: 3,
        runReconcile: (_db, _reg, options) => {
          stickyChecks.push(options?.quickCheck);
          if (options?.quickCheck && failOnce) {
            failOnce = false;
            throw new Error('SQLITE_INTEGRITY_FAILED');
          }
          return { ok: true };
        },
        onAlert: () => {},
        now: () => 200,
      });
      expect(sticky.runOnce().ok).toBe(false); // tick 0: checked, fails
      expect(sticky.runOnce().ok).toBe(true); // tick 1: MUST re-run quickCheck, succeeds
      expect(sticky.runOnce().ok).toBe(true); // tick 2: integrity proven -> skipped
      expect(stickyChecks).toEqual([true, true, false]);

      // Deleting one market row OR wiping the entire table fails loudly on reopen.
      new Bridge(store, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/');
      store.db.run("DELETE FROM exchange_markets WHERE market = 'BTC-USDC'");
      expect(() =>
        new Bridge(store, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/'),
      ).toThrow('EXCHANGE_MARKET_MISSING: BTC-USDC');
      store.db.run('DELETE FROM exchange_markets');
      expect(() =>
        new Bridge(store, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/'),
      ).toThrow('EXCHANGE_MARKET_MISSING:');

      // Pre-R2 DB with an existing empty exchange_markets table (or dropped markets with
      // remaining exchange_orders) and no exchange_meta sentinel must fail loudly on upgrade.
      const preUpgrade = new CustodyStore(':memory:');
      try {
        preUpgrade.db.exec('CREATE TABLE exchange_markets (market TEXT PRIMARY KEY, grid TEXT NOT NULL);');
        expect(() =>
          new Bridge(preUpgrade, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/'),
        ).toThrow('EXCHANGE_MARKET_MISSING:');
      } finally {
        preUpgrade.close();
      }
      const droppedMarkets = new CustodyStore(':memory:');
      try {
        new Bridge(droppedMarkets, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/');
        droppedMarkets.db.exec('DROP TABLE exchange_markets; DROP TABLE exchange_meta;');
        expect(() =>
          new Bridge(droppedMarkets, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/'),
        ).toThrow('EXCHANGE_MARKET_MISSING:');
      } finally {
        droppedMarkets.close();
      }

      // Restoring a row with a wrong grid fails with Stored market grid mismatch.
      const fresh = new CustodyStore(':memory:');
      try {
        new Bridge(fresh, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/');
        fresh.db.run("UPDATE exchange_markets SET grid = 'corrupt' WHERE market = 'BTC-USDC'");
        expect(() =>
          new Bridge(fresh, { mode: 'simulation', dbPath: ':memory:', enabled: [] }, 'http://localhost:8080/ui/'),
        ).toThrow('Stored market grid mismatch: BTC-USDC');
      } finally {
        fresh.close();
      }
    } finally {
      console.error = savedError;
      store.close();
    }
  });

  test('initializes exchange schema atomically on a file DB (rollback + 2-process race)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-custody-init-'));
    try {
      // True transactional-DDL rollback proof: pre-existing exchange_markets without meta/orders/trades/ledger
      // fails with EXCHANGE_MARKET_MISSING and rolls back all 4 newly created tables inside the IMMEDIATE tx.
      const rollbackPath = join(dir, 'rollback.sqlite');
      const rollbackStore = new CustodyStore(rollbackPath);
      try {
        rollbackStore.db.exec('CREATE TABLE exchange_markets (market TEXT PRIMARY KEY, grid TEXT NOT NULL);');
        expect(() =>
          new Bridge(rollbackStore, { mode: 'simulation', dbPath: rollbackPath, enabled: [] }, 'http://localhost:8080/ui/'),
        ).toThrow('EXCHANGE_MARKET_MISSING:');
        const tables = rollbackStore.db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'exchange_%' ORDER BY name",
          )
          .all()
          .map(row => row.name);
        expect(tables).toEqual(['exchange_markets']);
      } finally {
        rollbackStore.close();
      }

      // Two OS processes racing to initialize Bridge exchange schema on the same WAL file both succeed cleanly.
      const racePath = join(dir, 'race.sqlite');
      const initDb = new CustodyStore(racePath);
      initDb.close();
      const workerCode = `
        const [dbPath, bridgeMod, storeMod] = process.argv.slice(1);
        const { Bridge } = await import(bridgeMod);
        const { CustodyStore } = await import(storeMod);
        const store = new CustodyStore(dbPath);
        try {
          new Bridge(store, { mode: 'simulation', dbPath, enabled: [] }, 'http://localhost:8080/ui/');
          const seeded = store.db.query("SELECT value FROM exchange_meta WHERE key='markets_seeded'").get();
          const count = store.db.query('SELECT COUNT(*) AS c FROM exchange_markets').get();
          console.log('SEEDED=' + (seeded?.value ?? '') + ',COUNT=' + (count?.c ?? -1));
        } finally {
          store.close();
        }
      `;
      const bridgeMod = join(import.meta.dir, '..', 'bridge', 'bridge-api.ts');
      const storeMod = join(import.meta.dir, '..', 'store.ts');
      const spawn = () =>
        Bun.spawn([process.execPath, '-e', workerCode, racePath, bridgeMod, storeMod], { stdout: 'pipe', stderr: 'pipe' });
      const [p1, p2] = [spawn(), spawn()];
      const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
      const [o1, o2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
      const [e1, e2] = await Promise.all([new Response(p1.stderr).text(), new Response(p2.stderr).text()]);
      expect({ c1, e1 }).toEqual({ c1: 0, e1: '' });
      expect({ c2, e2 }).toEqual({ c2: 0, e2: '' });
      expect(o1).toContain(`SEEDED=1,COUNT=${MARKETS.length}`);
      expect(o2).toContain(`SEEDED=1,COUNT=${MARKETS.length}`);

      const check = new CustodyStore(racePath);
      try {
        const sentinel = check.db.query<{ value: string }, []>(
          "SELECT value FROM exchange_meta WHERE key='markets_seeded'",
        ).get();
        const marketCount = check.db.query<{ c: number }, []>(
          'SELECT COUNT(*) AS c FROM exchange_markets',
        ).get()!.c;
        expect(sentinel?.value).toBe('1');
        expect(marketCount).toBe(MARKETS.length);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
