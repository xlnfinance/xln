import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { MerkleExplorerNodeResponse } from '@xln/core/node/api/public/runtime-module';
import { getAdapter } from '../../../runtime/adapter';
import { useApp } from '../../../runtime/store';
import { Picker } from '../../Picker';
import { formatBytes } from '../storage-decoder';
import { MerkleBreadcrumbs } from './MerkleBreadcrumbs';
import { MerkleNodeDetail } from './MerkleNodeDetail';
import {
  parseExplorerHeightParam,
  resolveQuickJumpNodeId,
  shortMerkleHash,
} from './merkle-helpers';

const PAGE_LIMIT = 25;

export function MerkleTreeExplorer() {
  const [searchParams, setSearchParams] = useSearchParams();
  const connected = useApp(s => s.adapterStatus === 'connected');
  const nodeId = searchParams.get('node')?.trim() || 'root';
  const selectedHeight = parseExplorerHeightParam(searchParams.get('height'));
  const [node, setNode] = useState<MerkleExplorerNodeResponse | null>(null);
  const [children, setChildren] = useState<MerkleExplorerNodeResponse['children']>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [jumpInput, setJumpInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reqSeqRef = useRef(0);

  const updateParams = useCallback((nextNodeId: string, nextHeight: number | null) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'db');
    next.set('view', 'merkle');
    next.set('node', nextNodeId);
    if (nextHeight === null) next.delete('height');
    else next.set('height', String(nextHeight));
    setSearchParams(next, { replace: false });
  }, [searchParams, setSearchParams]);

  const loadNode = useCallback(async (cursor?: string) => {
    const adapter = getAdapter();
    if (!adapter) return;
    const seq = reqSeqRef.current + 1;
    reqSeqRef.current = seq;
    setBusy(true);
    setError('');
    try {
      const response = await adapter.read<MerkleExplorerNodeResponse>('storage/merkle', {
        q: nodeId,
        limit: PAGE_LIMIT,
        ...(selectedHeight !== null ? { atHeight: selectedHeight } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (reqSeqRef.current !== seq) return;
      setNode(response);
      setChildren(prev => (cursor ? [...prev, ...response.children] : response.children));
      setNextCursor(response.nextCursor);
    } catch (cause) {
      if (reqSeqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      if (!cursor) {
        setNode(null);
        setChildren([]);
        setNextCursor(null);
      }
    } finally {
      if (reqSeqRef.current === seq) setBusy(false);
    }
  }, [nodeId, selectedHeight]);

  useEffect(() => {
    if (connected) void loadNode();
    return () => {
      reqSeqRef.current += 1;
    };
  }, [connected, loadNode]);

  const handleJump = () => {
    const resolved = resolveQuickJumpNodeId(jumpInput);
    if (!resolved) {
      setError('Enter a node ID (root, entities, machine, entity:0x…) or a 32-byte Entity ID.');
      return;
    }
    setJumpInput('');
    updateParams(resolved, selectedHeight);
  };

  const heightChoices = [
    { id: 'live', name: node ? `Current state · R${node.liveHeight}` : 'Current state', mark: null },
    ...(node?.availableSnapshots ?? []).map(h => ({ id: String(h), name: `Checkpoint · R${h} (historical)`, mark: null })),
  ];
  const hasHistory = (node?.availableSnapshots.length ?? 0) > 0;

  return (
    <div className="stack" data-testid="merkle-tree-explorer">
      <div className="card">
        <div className="inspector-toolbar" style={{ marginBottom: node ? 12 : 0 }}>
          <Picker
            compact
            wide
            label="Time-travel view"
            testId="merkle-height-picker"
            value={selectedHeight === null ? 'live' : String(selectedHeight)}
            onChange={value => updateParams(nodeId, value === 'live' ? null : Number(value))}
            choices={heightChoices}
          />
          {hasHistory ? (
            <span className="note" style={{ fontSize: 12 }} data-testid="merkle-time-travel-note">
              Time-travel view
            </span>
          ) : null}
          <input
            className="input mono"
            placeholder="Jump: 0x… Entity ID or node ID"
            value={jumpInput}
            onChange={event => setJumpInput(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') handleJump(); }}
            data-testid="merkle-jump-input"
          />
          <button type="button" className="btn sm" onClick={handleJump} data-testid="merkle-jump-button">Open</button>
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void loadNode()}>
            {busy ? 'Loading…' : 'Refresh'}
          </button>
        </div>

        {error ? <p role="alert" className="note issue">{error}</p> : null}

        {node ? (
          <>
            <MerkleBreadcrumbs
              breadcrumbs={node.breadcrumbs}
              onNavigate={targetNodeId => updateParams(targetNodeId, selectedHeight)}
            />
            <div className="merkle-grid">
              <div className="merkle-children" data-testid="merkle-children">
                <div className="caps" style={{ marginBottom: 6 }}>
                  Children ({children.length}{nextCursor ? '+' : ''})
                </div>
                {children.length === 0 ? (
                  <p className="note">Terminal node — no child entries.</p>
                ) : (
                  <div className="merkle-child-list">
                    {children.map(child => (
                      <button
                        key={child.nodeId}
                        type="button"
                        className="merkle-child"
                        onClick={() => updateParams(child.nodeId, selectedHeight)}
                        data-testid={`merkle-child-${child.slot !== undefined ? child.slot : child.nodeId}`}
                      >
                        <span className="merkle-child-main">
                          {child.slot !== undefined ? (
                            <span className="merkle-slot mono">0x{child.slot.toString(16)}</span>
                          ) : null}
                          <span className="merkle-child-label">{child.label}</span>
                        </span>
                        <span className="merkle-child-meta mono faint">
                          {child.byteLength != null ? `${formatBytes(child.byteLength)} · ` : ''}
                          {shortMerkleHash(child.hash, 6, 4)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {nextCursor ? (
                  <button
                    type="button"
                    className="btn sm"
                    style={{ marginTop: 8 }}
                    disabled={busy}
                    onClick={() => void loadNode(nextCursor)}
                    data-testid="merkle-load-more"
                  >
                    Load more
                  </button>
                ) : null}
              </div>
              <MerkleNodeDetail node={node} />
            </div>
          </>
        ) : !busy && !error ? (
          <p className="note">Connect a Runtime to explore its Merkle tree.</p>
        ) : null}
      </div>
    </div>
  );
}
