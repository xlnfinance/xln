import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import {
  mergeRuntimeGraphProjections,
  projectRuntimeEnv,
  projectRuntimeGraphFrame,
  type RuntimeGraphCanonicity,
  type RuntimeGraphProjection,
} from '@xln/frontend/lib/network3d/runtimeGraphProjection';
import { getAdapter, getEmbeddedEnv } from '../../runtime/adapter';
import { useApp } from '../../runtime/store';
import { shortId } from '../../runtime/format';
import { Identicon } from '../Identicon';
import { Picker } from '../Picker';

const CANONICITY_OPTIONS: RuntimeGraphCanonicity[] = ['timestamp', 'height', 'left', 'right', 'hub'];

type PositionedNode = {
  id: string;
  label: string;
  isHub: boolean;
  jurisdiction: string;
  height: number;
  x: number;
  y: number;
  desynced: boolean;
};

const WIDTH = 680;
const HEIGHT = 360;

export function GraphInspector() {
  const navigate = useNavigate();
  const height = useApp(s => s.height);
  const [canonicity, setCanonicity] = useState<RuntimeGraphCanonicity>('height');
  const [search, setSearch] = useState('');
  const [graphFrame, setGraphFrame] = useState<RuntimeAdapterGraphFrame | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState('');
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const adapter = getAdapter();
    if (!adapter) return;
    let active = true;
    void adapter.read<RuntimeAdapterGraphFrame>('graph-frame').then(
      frame => { if (active) { setGraphFrame(frame); setError(''); } },
      cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); },
    );
    return () => { active = false; };
  }, [height]);

  const merged = useMemo(() => {
    const env = getEmbeddedEnv();
    const adapter = getAdapter();
    const projections: RuntimeGraphProjection[] = [];
    if (env) {
      projections.push(projectRuntimeEnv(env, {
        runtimeId: String(env.runtimeId),
        label: 'Local Runtime',
        adapterKind: 'browser',
      }));
    } else if (graphFrame && adapter) {
      projections.push(projectRuntimeGraphFrame(graphFrame, {
        runtimeId: adapter.runtimeId,
        label: 'Remote Runtime',
        adapterKind: 'remote',
      }));
    }
    return projections.length > 0 ? mergeRuntimeGraphProjections(projections, canonicity) : null;
  }, [graphFrame, canonicity]);

  const query = search.trim().toLowerCase();
  const nodes: PositionedNode[] = useMemo(() => {
    if (!merged) return [];
    const seen = new Set(merged.nodes.map(n => n.entityId.toLowerCase()));
    const nodeJurisdiction = new Map(merged.nodes.map(n => [n.entityId.toLowerCase(), n.selected.jurisdiction]));
    const remotePeers = new Map<string, string>();
    for (const edge of merged.accounts) {
      const edgeJurisdiction = nodeJurisdiction.get(edge.selected.observerEntityId.toLowerCase()) ?? '';
      for (const peerId of [edge.selected.leftEntityId, edge.selected.rightEntityId]) {
        const lower = peerId.toLowerCase();
        if (!seen.has(lower) && !remotePeers.has(lower)) {
          remotePeers.set(lower, edgeJurisdiction);
        }
      }
    }
    const localFiltered = merged.nodes.filter(node =>
      !query ||
      node.entityId.toLowerCase().includes(query) ||
      node.selected.label.toLowerCase().includes(query) ||
      node.selected.jurisdiction.toLowerCase().includes(query),
    );
    const peerFiltered = Array.from(remotePeers.entries())
      .filter(([id, j]) => !query || id.includes(query) || j.toLowerCase().includes(query))
      .map(([id, jurisdiction]) => ({
        entityId: id,
        selected: { label: shortId(id), isHub: true, jurisdiction, height: 0 },
        desynchronized: false,
      }));
    const allNodes = [...localFiltered, ...peerFiltered];
    const hubs = allNodes.filter(n => n.selected.isHub);
    const users = allNodes.filter(n => !n.selected.isHub);
    const place = (list: typeof allNodes, radiusX: number, radiusY: number, isHub: boolean): PositionedNode[] =>
      list.map((node, index) => {
        const angle = (Math.PI * 2 * index) / Math.max(1, list.length) - Math.PI / 2;
        return {
          id: node.entityId,
          label: node.selected.label || shortId(node.entityId),
          isHub,
          jurisdiction: node.selected.jurisdiction,
          height: node.selected.height,
          x: WIDTH / 2 + Math.cos(angle) * radiusX,
          y: HEIGHT / 2 + Math.sin(angle) * radiusY,
          desynced: node.desynchronized,
        };
      });
    return [...place(hubs, hubs.length > 1 ? 110 : 0, hubs.length > 1 ? 65 : 0, true), ...place(users, 240, 128, false)];
  }, [merged, query]);

  const nodeMap = useMemo(() => new Map(nodes.map(node => [node.id.toLowerCase(), node])), [nodes]);
  const edges = useMemo(
    () => (merged?.accounts ?? []).filter(edge => nodeMap.has(edge.selected.leftEntityId.toLowerCase()) && nodeMap.has(edge.selected.rightEntityId.toLowerCase())),
    [merged, nodeMap],
  );
  const selectedNode = merged?.nodes.find(node => node.entityId === selectedNodeId) ?? null;
  const selectedAccount = merged?.accounts.find(account => account.accountId === selectedAccountId) ?? null;
  const deltas = selectedAccount ? Array.from(selectedAccount.selected.account.state.deltas.entries()) : [];

  return (
    <div className="stack" data-testid="pro-graph-inspector">
      <div className="card">
        <div className="inspector-toolbar">
          <input className="input" placeholder="Search an entity, a hub or a network" value={search} onChange={event => setSearch(event.target.value)} />
          <div className="field-row" style={{ gap: 6 }}>
            <span className="caps">Show</span>
            <Picker compact label="Show" testId="graph-canonicity" value={canonicity} onChange={setCanonicity}
              choices={CANONICITY_OPTIONS.map(option => ({ id: option, name: option, mark: null }))} />
          </div>
          <span className="note num">{nodes.length} entities · {edges.length} accounts · {merged?.jMachines.length ?? 0} networks</span>
        </div>
        {error ? <p role="alert" className="note issue">{error}</p> : null}
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="inspector-graph-svg" role="img" aria-label="Network topology graph">
          {edges.map(edge => {
            const left = nodeMap.get(edge.selected.leftEntityId);
            const right = nodeMap.get(edge.selected.rightEntityId);
            if (!left || !right) return null;
            const active = edge.accountId === selectedAccountId;
            const disputed = Boolean(edge.selected.account.activeDispute);
            return (
              <line
                key={edge.accountId}
                x1={left.x}
                y1={left.y}
                x2={right.x}
                y2={right.y}
                stroke={disputed ? 'var(--dispute)' : active ? 'var(--accent)' : edge.desynchronized ? 'var(--risk)' : 'var(--line-2, #4a5b6a)'}
                strokeWidth={active ? 3 : 1.75}
                style={{ cursor: 'pointer' }}
                onClick={() => { setSelectedAccountId(edge.accountId); setSelectedNodeId(''); }}
              />
            );
          })}
          {nodes.map(node => {
            const active = node.id === selectedNodeId;
            return (
              <g
                key={node.id}
                role="button"
                tabIndex={0}
                aria-label={node.label}
                aria-pressed={active}
                style={{ cursor: 'pointer' }}
                onClick={() => { setSelectedNodeId(node.id); setSelectedAccountId(''); }}
                onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.dispatchEvent(new MouseEvent('click', { bubbles: true })); }}
              >
                <circle
                  cx={node.x}
                  cy={node.y}
                  r={node.isHub ? 18 : 12}
                  fill={node.isHub ? 'var(--accent)' : 'var(--slate)'}
                  stroke={active ? 'var(--ink)' : node.desynced ? 'var(--risk)' : 'transparent'}
                  strokeWidth={active ? 2.5 : 1.5}
                />
                <text x={node.x} y={node.y + (node.isHub ? 32 : 26)} textAnchor="middle" fill="var(--ink)" fontSize="11">
                  {node.label.slice(0, 18)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {selectedNode ? (
        <div className="card">
          <div className="sect" style={{ marginTop: 0 }}>
            <h3 className="caps identity"><Identicon id={selectedNode.entityId} size="line" />{selectedNode.selected.isHub ? 'Hub' : 'Entity'} · {selectedNode.selected.label}</h3>
            <span className="actions" style={{ marginTop: 0 }}>
              <button type="button" className="btn sm" onClick={() => navigate(`/accounts/${selectedNode.entityId}`)}>Open account</button>
              <button type="button" className="btn sm ghost" onClick={() => navigate(`/move?to=account&account=${selectedNode.entityId}`)}>Move money</button>
            </span>
          </div>
          <div className="kv"><span className="k">Entity ID</span><span className="v mono">{selectedNode.entityId}</span></div>
          <div className="kv"><span className="k">Jurisdiction</span><span className="v">{selectedNode.selected.jurisdiction || '—'}</span></div>
          <div className="kv"><span className="k">Height</span><span className="v num">E{selectedNode.selected.height}</span></div>
          <div className="kv"><span className="k">Out of sync</span><span className="v">{selectedNode.desynchronized ? 'yes' : 'no'}</span></div>
        </div>
      ) : null}

      {selectedAccount ? (
        <div className="card">
          <h3 className="caps">Account · {shortId(selectedAccount.selected.leftEntityId)} ↔ {shortId(selectedAccount.selected.rightEntityId)}</h3>
          <div className="kv"><span className="k">Pages</span><span className="v num">A{selectedAccount.selected.height}</span></div>
          <div className="kv"><span className="k">Waiting to be signed</span><span className="v num">{selectedAccount.selected.account.mempool.length}</span></div>
          {selectedAccount.selected.account.owed.map(({ toEntityId, tokenId, amount }) => (
            <div key={`owed-${tokenId}`} className="kv" data-testid={`graph-owed-${tokenId}`}>
              <span className="k">Held for {shortId(toEntityId)}, not passed on</span>
              <span className="v mono">{amount.toString()} of token #{tokenId}</span>
            </div>
          ))}
          <div className="kv"><span className="k">Dispute</span><span className="v">{selectedAccount.selected.account.activeDispute ? `open (ends at ${selectedAccount.selected.account.activeDispute.disputeTimeout})` : 'none'}</span></div>
          {deltas.map(([tokenId, delta]) => (
            <div key={tokenId} className="kv">
              <span className="k">Limits of token #{tokenId}</span>
              <span className="v mono">-{delta.leftCreditLimit.toString()} ≤ {(delta.ondelta + delta.offdelta).toString()} ≤ {(delta.collateral + delta.rightCreditLimit).toString()}</span> {/* DELTA_MATH_ALLOWED: raw left-axis invariant display */}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
