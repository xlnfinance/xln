import { useState } from 'react';
import { safeStringify } from '@xln/core/protocol/serialization';
import type { MerkleExplorerNodeResponse } from '@xln/core/node/api/public/runtime-module';
import { formatBytes } from '../storage-decoder';

type DetailTab = 'decoded' | 'raw';

type MerkleNodeDetailProps = Readonly<{
  node: MerkleExplorerNodeResponse;
}>;

export function MerkleNodeDetail({ node }: MerkleNodeDetailProps) {
  const [detailTab, setDetailTab] = useState<DetailTab>('decoded');
  const [copied, setCopied] = useState(false);

  const copyHash = () => {
    if (!node.hash || !navigator.clipboard) return;
    void navigator.clipboard.writeText(node.hash).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    }, () => undefined);
  };

  return (
    <div className="merkle-detail" data-testid="merkle-node-detail">
      <div className="merkle-detail-head">
        <div>
          <div className="caps">{node.kind}{node.tag !== null ? ` · 0x${node.tag.toString(16)} ${node.tagName ?? ''}` : ''}</div>
          <h4 style={{ margin: '2px 0 0' }}>{node.label}</h4>
        </div>
        <span
          className={node.within10KbBudget ? 'merkle-badge-ok num' : 'merkle-badge-over num'}
          data-testid="merkle-budget-badge"
        >
          {formatBytes(node.physicalBytes)} {node.within10KbBudget ? '< 10 KB' : '≥ 10 KB'}
        </span>
      </div>

      <div className="merkle-meta-grid">
        <div>
          <span className="caps">Node ID</span>
          <span className="mono merkle-wrap">{node.nodeId}</span>
        </div>
        <div>
          <span className="caps">Hash</span>
          <span className="mono merkle-wrap">
            {node.hash ?? '—'}
            {node.hash ? (
              <button type="button" className="btn sm ghost" style={{ marginLeft: 6 }} onClick={copyHash}>
                {copied ? 'Copied' : 'Copy'}
              </button>
            ) : null}
          </span>
        </div>
        <div>
          <span className="caps">Logical size</span>
          <span className="num">{formatBytes(node.logicalBytes)}{node.chunkCount > 0 ? ` (${node.chunkCount} chunks)` : ''}</span>
        </div>
        <div>
          <span className="caps">Leaves</span>
          <span className="num">{node.leafCount === null ? '—' : node.leafCount.toLocaleString()}</span>
        </div>
        {node.path ? (
          <div>
            <span className="caps">Path nibbles ({node.path.length})</span>
            <span className="mono merkle-wrap">{node.path.length === 0 ? 'root []' : node.path.map(n => n.toString(16)).join('')}</span>
          </div>
        ) : null}
      </div>

      <div className="segc" role="group" aria-label="Node view" style={{ marginTop: 12, marginBottom: 8 }}>
        <button type="button" className={detailTab === 'decoded' ? 'active' : ''} onClick={() => setDetailTab('decoded')}>
          Decoded state
        </button>
        <button type="button" className={detailTab === 'raw' ? 'active' : ''} onClick={() => setDetailTab('raw')}>
          Raw hex
        </button>
      </div>

      {detailTab === 'decoded' ? (
        <pre className="inspector-pre" data-testid="merkle-decoded-state">{safeStringify(node.decoded, 2)}</pre>
      ) : (
        <div className="stack" style={{ gap: 6 }}>
          <div className="caps">Physical key</div>
          <pre className="inspector-pre">{node.physicalKeyHex ?? '—'}</pre>
          <div className="caps">Value hex (capped at 10 KB preview)</div>
          <pre className="inspector-pre">{node.rawHex ?? '(no raw payload)'}</pre>
        </div>
      )}
    </div>
  );
}
