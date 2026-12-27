import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { safeStringify } from '@xln/core/protocol/serialization';
import type { RuntimeAdapterTimelineIndexPage, StorageHead } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeSecurityIncident } from '@xln/core/protocol/errors/security-incident';
import { getAdapter, getEmbeddedEnv } from '../../runtime/adapter';
import { useApp } from '../../runtime/store';
import { decodeBlob, formatBytes, type DecodedBlob } from './storage-decoder';
import { MerkleTreeExplorer } from './merkle/MerkleTreeExplorer';
import { Picker } from '../Picker';

type DbMeta = { name: string; version?: number };
type DbEntry = { index: number; key: DecodedBlob; value: DecodedBlob };
type KindFilter = 'all' | 'core' | 'infra';
type DbViewMode = 'merkle' | 'raw';

const PAGE_SIZE = 50;
const classifyDb = (name: string): 'core' | 'infra' =>
  name.endsWith('-infra') ? 'infra' : /(frame|wal|runtime|entity|account|level-js-db-)/i.test(name) ? 'core' : 'infra';

const readStoreNames = (name: string): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onerror = () => reject(request.error ?? new Error(`Cannot open ${name}`));
    request.onsuccess = () => {
      const db = request.result;
      const names = Array.from(db.objectStoreNames).sort();
      db.close();
      resolve(names);
    };
  });

const readPage = (dbName: string, storeName: string, offset: number): Promise<{ rows: DbEntry[]; hasMore: boolean }> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onerror = () => reject(request.error ?? new Error(`Cannot open ${dbName}`));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const rows: DbEntry[] = [];
      let skipped = 0;
      let hasMore = false;
      const cursorReq = store.openCursor();
      cursorReq.onerror = () => { db.close(); reject(cursorReq.error ?? new Error('Cursor failed')); };
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) { db.close(); resolve({ rows, hasMore: false }); return; }
        if (skipped < offset) { skipped += 1; cursor.continue(); return; }
        if (rows.length >= PAGE_SIZE) { hasMore = true; db.close(); resolve({ rows, hasMore }); return; }
        const key = decodeBlob(cursor.key, true);
        rows.push({
          index: offset + rows.length,
          key,
          value: decodeBlob(cursor.value, false, key.label),
        });
        cursor.continue();
      };
    };
  });

export function DatabaseInspector() {
  const [searchParams, setSearchParams] = useSearchParams();
  const viewMode: DbViewMode = searchParams.get('view') === 'raw' ? 'raw' : 'merkle';
  const setViewMode = (mode: DbViewMode) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'db');
    next.set('view', mode);
    setSearchParams(next, { replace: false });
  };
  const height = useApp(s => s.height);
  const [dbs, setDbs] = useState<DbMeta[]>([]);
  const [kind, setKind] = useState<KindFilter>('all');
  const [selectedDb, setSelectedDb] = useState('');
  const [stores, setStores] = useState<string[]>([]);
  const [selectedStore, setSelectedStore] = useState('');
  const [rows, setRows] = useState<DbEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [head, setHead] = useState<StorageHead | null>(null);
  const [timeline, setTimeline] = useState<RuntimeAdapterTimelineIndexPage | null>(null);
  const [verification, setVerification] = useState<string>('');
  const [verifying, setVerifying] = useState(false);

  const connected = useApp(s => s.adapterStatus === 'connected');
  const env = connected ? getEmbeddedEnv() : null;
  const incidents: RuntimeSecurityIncident[] = useMemo(() => {
    const map = env?.infrastructure?.securityIncidents;
    return map ? Array.from(map.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt) : [];
  }, [env, height]);

  const loadDiagnostics = useCallback(async () => {
    const adapter = getAdapter();
    if (!adapter) return;
    try {
      const [nextHead, nextTimeline] = await Promise.all([
        adapter.read<StorageHead>('head'),
        adapter.read<RuntimeAdapterTimelineIndexPage>('timeline-index', { limit: 25, scanLimit: 120 }),
      ]);
      setHead(nextHead);
      setTimeline(nextTimeline);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  const discoverDbs = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const api = indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string; version?: number }>> };
      if (typeof api.databases !== 'function') {
        setDbs([]);
        setError('This browser does not list its databases.');
        return;
      }
      const list = (await api.databases())
        .filter((item): item is DbMeta => Boolean(item.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      setDbs(list);
      setSelectedDb(current => (current && list.some(entry => entry.name === current) ? current : list[0]?.name ?? ''));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadDiagnostics();
    void discoverDbs();
  }, [loadDiagnostics, discoverDbs]);

  useEffect(() => {
    if (!selectedDb) { setStores([]); setSelectedStore(''); return; }
    void readStoreNames(selectedDb).then(names => {
      setStores(names);
      setSelectedStore(current => (current && names.includes(current) ? current : names[0] ?? ''));
    }, cause => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [selectedDb]);

  const loadRows = useCallback(async (append: boolean) => {
    if (!selectedDb || !selectedStore) { setRows([]); setHasMore(false); return; }
    setBusy(true);
    setError('');
    try {
      const offset = append ? rows.length : 0;
      const result = await readPage(selectedDb, selectedStore, offset);
      setRows(prev => (append ? [...prev, ...result.rows] : result.rows));
      setHasMore(result.hasMore);
      if (!append) setExpanded(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [selectedDb, selectedStore, rows.length]);

  useEffect(() => {
    if (selectedDb && selectedStore) void loadRows(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDb, selectedStore]);

  const verifyWal = async () => {
    const adapter = getAdapter();
    if (!adapter) return;
    setVerifying(true);
    setError('');
    try {
      setVerification(safeStringify(await adapter.control('verify-chain'), 2));
    } catch (cause) {
      setVerification('');
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setVerifying(false);
    }
  };

  const visibleDbs = dbs.filter(db => kind === 'all' || classifyDb(db.name) === kind);
  const query = search.trim().toLowerCase();
  const visibleRows = query
    ? rows.filter(row => row.key.preview.toLowerCase().includes(query) || row.value.preview.toLowerCase().includes(query))
    : rows;
  const activeIncidents = env?.infrastructure?.securityIncidents
    ? incidents.filter(item => item.status === 'active').length
    : null;

  return (
    <div className="stack" data-testid="pro-db-inspector">
      <div className="segc" role="group" aria-label="Storage inspector view" style={{ width: 'fit-content' }}>
        <button
          type="button"
          className={viewMode === 'merkle' ? 'active' : ''}
          onClick={() => setViewMode('merkle')}
          data-testid="db-view-merkle"
        >
          Merkle tree
        </button>
        <button
          type="button"
          className={viewMode === 'raw' ? 'active' : ''}
          onClick={() => setViewMode('raw')}
          data-testid="db-view-raw"
        >
          Raw IndexedDB
        </button>
      </div>

      {viewMode === 'merkle' ? <MerkleTreeExplorer /> : (
      <div className="card">
        <div className="sect" style={{ marginTop: 0 }}>
          <h3 className="caps">What is saved</h3>
          <span className="actions" style={{ marginTop: 0 }}>
            <button type="button" className="btn sm ghost" onClick={() => void loadDiagnostics()}>Refresh</button>
            <button type="button" className="btn sm" disabled={verifying} onClick={() => void verifyWal()} data-testid="pro-verify-wal">
              {verifying ? 'Checking…' : 'Check all of it'}
            </button>
          </span>
        </div>
        <div className="inspector-metrics">
          <div><span className="caps">State now</span><strong className="num">R{height}</strong></div>
          <div><span className="caps">Saved state</span><strong className="num">{head ? `R${head.latestHeight}` : '—'}</strong></div>
          <div><span className="caps">Last full copy</span><strong className="num">{head ? `R${head.latestSnapshotHeight}` : '—'}</strong></div>
          <div><span className="caps">Size limit</span><strong className="num">{head ? formatBytes(head.epochMaxBytes) : '—'}</strong></div>
          <div>
            <span className="caps">Incidents</span>
            {activeIncidents === null ? <strong>not known</strong> : (
              <strong>
                {activeIncidents > 0 ? `${activeIncidents} open` : 'none'}
              </strong>
            )}
          </div>
        </div>
        {incidents.length > 0 ? (
          <div style={{ marginTop: 10 }}>
            {incidents.slice(0, 10).map(item => (
              <div key={item.id} className="kv">
                <span className="k mono">{item.code} ({item.status})</span>
                <span className="v">{item.summary}</span>
              </div>
            ))}
          </div>
        ) : null}
        {verification ? (
          <details open style={{ marginTop: 10 }}>
            <summary className="note" style={{ cursor: 'pointer' }}>Result of the check</summary>
            <pre className="inspector-pre">{verification}</pre>
          </details>
        ) : null}
        {timeline?.entries?.length ? (
          <details style={{ marginTop: 10 }}>
            <summary className="note" style={{ cursor: 'pointer' }}>Newest states ({timeline.entries.length})</summary>
            <div style={{ marginTop: 6 }}>
              {timeline.entries.map(entry => (
                <div key={`${entry.runtimeId}:${entry.height}`} className="kv">
                  <span className="k mono">R{entry.height} · {entry.graphChanged ? 'graph' : entry.materialized ? 'snapshot' : 'frame'}</span>
                  <span className="v mono">{new Date(entry.timestamp).toISOString()}</span>
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </div>

      <div className="segc" role="group" aria-label="Storage inspector view" style={{ width: 'fit-content' }}>
        <button
          type="button"
          className={viewMode === 'merkle' ? 'active' : ''}
          onClick={() => setViewMode('merkle')}
          data-testid="db-view-merkle"
        >
          Merkle tree
        </button>
        <button
          type="button"
          className={viewMode === 'raw' ? 'active' : ''}
          onClick={() => setViewMode('raw')}
          data-testid="db-view-raw"
        >
          Raw IndexedDB
        </button>
      </div>

      {viewMode === 'merkle' ? <MerkleTreeExplorer /> : (
      <div className="card">
        <div className="sect" style={{ marginTop: 0 }}>
          <h3 className="caps">Records in the databases</h3>
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void discoverDbs()}>Scan again</button>
        </div>
        {error ? <p role="alert" className="note issue">{error}</p> : null}
        <div className="inspector-toolbar">
          <div className="segc" role="group" aria-label="Database filter">
            {(['all', 'core', 'infra'] as const).map(entry => (
              <button key={entry} type="button" className={kind === entry ? 'active' : ''} onClick={() => setKind(entry)}>{entry}</button>
            ))}
          </div>
          <Picker compact label="Database" testId="pro-db-select" value={selectedDb || null} onChange={setSelectedDb}
            choices={visibleDbs.map(db => ({ id: db.name, name: `${db.name} (v${db.version ?? 1})`, mark: null }))} />
          <Picker compact label="Object store" testId="pro-db-store" value={selectedStore || null} onChange={setSelectedStore}
            choices={stores.map(store => ({ id: store, name: store, mark: null }))} />
          <input className="input" placeholder="Search keys and values" value={search} onChange={event => setSearch(event.target.value)} />
        </div>
        <div className="inspector-table">
          {visibleRows.map(row => (
            <div key={row.index} className="inspector-row">
              <button type="button" className="inspector-row-head" onClick={() => setExpanded(expanded === row.index ? null : row.index)}>
                <span className="mono">{row.key.preview}</span>
                <span className={row.value.valid === false ? 'issue num' : 'faint num'}>
                  {row.value.label} · {formatBytes(row.value.byteLength)}
                </span>
              </button>
              {expanded === row.index ? (
                <div className="inspector-row-body">
                  <div className="caps">Key ({formatBytes(row.key.byteLength)})</div>
                  <pre className="inspector-pre">{row.key.pretty ?? row.key.preview}</pre>
                  <div className="caps">Value ({row.value.label}, {formatBytes(row.value.byteLength)})</div>
                  <pre className="inspector-pre">{row.value.pretty ?? row.value.preview}</pre>
                </div>
              ) : (
                <div className="note mono" style={{ overflowWrap: 'anywhere' }}>{row.value.preview}</div>
              )}
            </div>
          ))}
          {!busy && visibleRows.length === 0 ? <p className="note">No records here.</p> : null}
        </div>
        {hasMore ? (
          <div style={{ marginTop: 10 }}>
            <button type="button" className="btn sm" disabled={busy} onClick={() => void loadRows(true)}>Load next {PAGE_SIZE}</button>
          </div>
        ) : null}
      </div>
      )}
    </div>
  );
}
