import { useMemo, useState } from 'react';
import { safeStringify } from '@xln/core/protocol/serialization';
import type { JReplica } from '@xln/core/node/api/public/runtime-module';
import { withRuntimeCommittedRead } from '@xln/core/runtime/frame/lifecycle/writer-lock';
import { getEmbeddedEnv } from '../../runtime/adapter';
import { useApp } from '../../runtime/store';
import { shortId } from '../../runtime/format';

type BytecodeRow = { name: string; address: string; bytes: number | null; error: string };
type SolvencyRow = { key: string; reserves: bigint; collateral: bigint; delta: bigint };

const byteLength = (code: unknown): number => {
  if (typeof code === 'string') return code.startsWith('0x') ? Math.max(0, (code.length - 2) / 2) : code.length;
  if (code instanceof Uint8Array) return code.byteLength;
  throw new Error('Unsupported bytecode value');
};

export function ReplicaInspector() {
  const height = useApp(s => s.height);
  const env = getEmbeddedEnv();
  const [selectedJ, setSelectedJ] = useState('');
  const [selectedEntity, setSelectedEntity] = useState('');
  const [bytecode, setBytecode] = useState<BytecodeRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [rawDump, setRawDump] = useState('');

  const jMachines = useMemo(() => (env ? Array.from(env.state.jReplicas.values()) : []), [env, height]);
  const entities = useMemo(() => (env ? Array.from(env.state.eReplicas.entries()) : []), [env, height]);
  const activeJ: JReplica | null = jMachines.find(item => item.name === selectedJ) ?? jMachines[0] ?? null;

  const solvencyRows: SolvencyRow[] = useMemo(() => {
    if (!env) return [];
    const totals = new Map<string, { reserves: bigint; collateral: bigint }>();
    for (const replica of env.state.eReplicas.values()) {
      const jName = replica.state.config.jurisdiction?.name || 'default';
      for (const [tokenId, amount] of replica.state.reserves.entries()) {
        const key = `${jName}:#${tokenId}`;
        const cur = totals.get(key) ?? { reserves: 0n, collateral: 0n };
        cur.reserves += amount;
        totals.set(key, cur);
      }
      for (const account of replica.state.accounts.values()) {
        if (replica.entityId.toLowerCase() !== account.state.leftEntity.toLowerCase()) continue;
        for (const [tokenId, delta] of account.state.deltas.entries()) {
          const key = `${jName}:#${tokenId}`;
          const cur = totals.get(key) ?? { reserves: 0n, collateral: 0n };
          cur.collateral += delta.collateral;
          totals.set(key, cur);
        }
      }
    }
    return Array.from(totals.entries())
      .map(([key, value]) => ({ key, reserves: value.reserves, collateral: value.collateral, delta: value.reserves + value.collateral }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }, [env, height]);

  const inspectBytecode = async () => {
    if (!env || !activeJ) return;
    const provider = env.infrastructure?.liveJAdapters?.get(activeJ.name)?.provider as { getCode?: (address: string) => Promise<unknown> } | undefined;
    const entries = [
      ['Depository', activeJ.contracts?.depository],
      ['EntityRegistry', activeJ.contracts?.entityRegistry],
      ['Court', activeJ.contracts?.account],
      ['ClauseEvaluator', activeJ.contracts?.clauseEvaluator],
    ].filter((entry): entry is [string, string] => Boolean(entry[1]));
    setBusy(true);
    try {
      const rows = await Promise.all(entries.map(async ([name, address]): Promise<BytecodeRow> => {
        if (!provider?.getCode) return { name, address, bytes: null, error: 'No contract provider' };
        try {
          return { name, address, bytes: byteLength(await provider.getCode(address)), error: '' };
        } catch (cause) {
          return { name, address, bytes: null, error: cause instanceof Error ? cause.message : String(cause) };
        }
      }));
      setBytecode(rows);
    } finally {
      setBusy(false);
    }
  };

  const dumpEntity = async (key: string) => {
    if (!env) return;
    setSelectedEntity(key);
    const snapshot = await withRuntimeCommittedRead(env, () => {
      const replica = env.state.eReplicas.get(key);
      if (!replica) return null;
      return {
        entityId: replica.entityId,
        signerId: replica.signerId,
        height: replica.state.height,
        jurisdiction: replica.state.config.jurisdiction,
        reserves: replica.state.reserves,
        jBatchState: replica.state.jBatchState,
        accountCount: replica.state.accounts.size,
        accounts: Array.from(replica.state.accounts.entries()).map(([peer, acc]) => ({
          peer,
          height: acc.currentHeight,
          pending: acc.pendingFrame?.height ?? null,
          mempool: acc.mempool.length,
          deltas: acc.state.deltas,
        })),
      };
    });
    setRawDump(snapshot ? safeStringify(snapshot, 2) : 'Replica unavailable');
  };

  if (!env) {
    return <div className="card" data-testid="pro-replica-inspector"><p className="note">Replica and bytecode inspection require a local embedded runtime.</p></div>;
  }

  return (
    <div className="stack" data-testid="pro-replica-inspector">
      <div className="card">
        <div className="sect" style={{ marginTop: 0 }}>
          <h3 className="caps">Jurisdiction Machine &amp; Bytecode</h3>
          <span className="actions" style={{ marginTop: 0 }}>
            <select className="input" value={activeJ?.name ?? ''} onChange={event => setSelectedJ(event.target.value)}>
              {jMachines.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
            </select>
            <button type="button" className="btn sm" disabled={busy || !activeJ} onClick={() => void inspectBytecode()}>
              {busy ? 'Reading…' : 'Check EIP-170 bytecode'}
            </button>
          </span>
        </div>
        {activeJ ? (
          <>
            <div className="inspector-metrics">
              <div><span className="caps">Block</span><strong className="num">{activeJ.blockNumber.toString()}</strong></div>
              <div><span className="caps">Chain ID</span><strong className="num">{activeJ.chainId ?? '—'}</strong></div>
              <div><span className="caps">Mempool</span><strong className="num">{activeJ.mempool.length}</strong></div>
            </div>
            {bytecode.length > 0 ? (
              <div style={{ marginTop: 10 }}>
                {bytecode.map(row => (
                  <div key={row.name} className="kv">
                    <span className="k">{row.name} · <code className="mono">{shortId(row.address)}</code></span>
                    <span className="v mono" style={{ color: row.error || (row.bytes ?? 0) > 24_576 ? 'var(--dispute)' : 'var(--coll)' }}>
                      {row.error || `${(row.bytes ?? 0).toLocaleString()} / 24,576 B`}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : <p className="note">No Jurisdiction replicas loaded.</p>}
      </div>

      <div className="card">
        <h3 className="caps">Local Conservation Summary</h3>
        {solvencyRows.map(row => (
          <div key={row.key} className="kv">
            <span className="k mono">{row.key}</span>
            <span className="v mono">reserves={row.reserves.toString()} · collateral={row.collateral.toString()}</span>
          </div>
        ))}
        {solvencyRows.length === 0 ? <p className="note">No committed balances yet.</p> : null}
      </div>

      <div className="card">
        <div className="sect" style={{ marginTop: 0 }}>
          <h3 className="caps">Entity &amp; Account Replicas ({entities.length})</h3>
        </div>
        <div className="chips">
          {entities.map(([key, replica]) => (
            <button key={key} type="button" className={selectedEntity === key ? 'active' : ''} onClick={() => void dumpEntity(key)}>
              {shortId(replica.entityId)} · E{replica.state.height}
            </button>
          ))}
        </div>
        {rawDump ? <pre className="inspector-pre" style={{ marginTop: 10 }}>{rawDump}</pre> : <p className="note" style={{ marginTop: 8 }}>Select a replica to inspect committed state.</p>}
      </div>
    </div>
  );
}
