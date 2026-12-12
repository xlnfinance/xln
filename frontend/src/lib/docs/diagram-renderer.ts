interface SeqParticipant {
  id: string;
  label: string;
}

type SeqStep =
  | { kind: 'note'; fromIdx: number; toIdx: number; text: string }
  | { kind: 'msg'; fromIdx: number; toIdx: number; dashed: boolean; text: string };

interface FlowNode {
  id: string;
  title: string;
  lines: string[];
  group: string | null;
}

interface FlowEdge {
  from: string;
  to: string;
  label: string;
  style: 'solid' | 'dashed' | 'bidi';
}

interface FlowSubgraph {
  id: string;
  title: string;
  nodeIds: string[];
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeSvgArrow(direction: 'down' | 'right' | 'left', dashed = false): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `docs-svg-arrow is-${direction}`);
  if (direction === 'down') {
    svg.setAttribute('viewBox', '0 0 24 28');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '28');
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', '12');
    line.setAttribute('y1', '2');
    line.setAttribute('x2', '12');
    line.setAttribute('y2', '23');
    line.setAttribute('stroke', '#171717');
    line.setAttribute('stroke-width', '1.2');
    if (dashed) line.setAttribute('stroke-dasharray', '3 3');
    const head = document.createElementNS(SVG_NS, 'path');
    head.setAttribute('d', 'M8.5 19.5 L12 24 L15.5 19.5');
    head.setAttribute('fill', 'none');
    head.setAttribute('stroke', '#171717');
    head.setAttribute('stroke-width', '1.2');
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', '12');
    dot.setAttribute('cy', '4');
    dot.setAttribute('r', '1.8');
    dot.setAttribute('fill', '#000000');
    dot.setAttribute('class', 'docs-svg-pulse-v');
    svg.append(line, head, dot);
  } else {
    svg.setAttribute('viewBox', '0 0 120 14');
    svg.setAttribute('preserveAspectRatio', 'none');
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', direction === 'right' ? '2' : '118');
    line.setAttribute('y1', '7');
    line.setAttribute('x2', direction === 'right' ? '115' : '5');
    line.setAttribute('y2', '7');
    line.setAttribute('stroke', '#171717');
    line.setAttribute('stroke-width', '1.1');
    if (dashed) line.setAttribute('stroke-dasharray', '4 3');
    const head = document.createElementNS(SVG_NS, 'path');
    head.setAttribute('d', direction === 'right' ? 'M111 3.5 L117 7 L111 10.5' : 'M9 3.5 L3 7 L9 10.5');
    head.setAttribute('fill', 'none');
    head.setAttribute('stroke', '#171717');
    head.setAttribute('stroke-width', '1.1');
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cy', '7');
    dot.setAttribute('r', '1.8');
    dot.setAttribute('fill', '#000000');
    dot.setAttribute('class', direction === 'right' ? 'docs-svg-pulse-r' : 'docs-svg-pulse-l');
    svg.append(line, head, dot);
  }
  return svg;
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function splitLabelLines(raw: string): string[] {
  return raw
    .replace(/^["']|["']$/g, '')
    .split(/<br\s*\/?>/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseSequenceDiagram(lines: string[]): HTMLElement {
  const participants: SeqParticipant[] = [];
  const indexById = new Map<string, number>();
  const steps: SeqStep[] = [];

  const ensureParticipant = (id: string, label?: string): number => {
    const existing = indexById.get(id);
    if (existing !== undefined) return existing;
    const idx = participants.length;
    participants.push({ id, label: label ?? id });
    indexById.set(id, idx);
    return idx;
  };

  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) continue;
    const partMatch = line.match(/^participant\s+([A-Za-z0-9_]+)(?:\s+as\s+(.+))?$/);
    if (partMatch) {
      ensureParticipant(partMatch[1] ?? '', (partMatch[2] ?? partMatch[1] ?? '').trim());
      continue;
    }
    const noteMatch = line.match(/^Note\s+over\s+([A-Za-z0-9_]+)(?:\s*,\s*([A-Za-z0-9_]+))?\s*:\s*(.+)$/i);
    if (noteMatch) {
      const a = ensureParticipant(noteMatch[1] ?? '');
      const b = noteMatch[2] ? ensureParticipant(noteMatch[2]) : a;
      steps.push({ kind: 'note', fromIdx: Math.min(a, b), toIdx: Math.max(a, b), text: (noteMatch[3] ?? '').trim() });
      continue;
    }
    const msgMatch = line.match(/^([A-Za-z0-9_]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (msgMatch) {
      const fromIdx = ensureParticipant(msgMatch[1] ?? '');
      const toIdx = ensureParticipant(msgMatch[3] ?? '');
      const dashed = (msgMatch[2] ?? '').startsWith('--');
      steps.push({ kind: 'msg', fromIdx, toIdx, dashed, text: (msgMatch[4] ?? '').trim() });
    }
  }

  const wrap = makeEl('figure', 'docs-diagram docs-seq-diagram');
  wrap.setAttribute('data-diagram-kind', 'sequence');
  const grid = makeEl('div', 'docs-seq-grid');
  const cols = Math.max(participants.length, 1);
  grid.style.setProperty('--seq-cols', String(cols));

  const headerRow = makeEl('div', 'docs-seq-actors');
  for (const p of participants) {
    const actor = makeEl('div', 'docs-seq-actor');
    actor.appendChild(makeEl('span', 'docs-seq-actor-id', p.id));
    if (p.label !== p.id) actor.appendChild(makeEl('span', 'docs-seq-actor-name', p.label));
    headerRow.appendChild(actor);
  }
  grid.appendChild(headerRow);

  for (const step of steps) {
    if (step.kind === 'note') {
      const note = makeEl('div', 'docs-seq-note', step.text);
      note.style.gridColumn = `${step.fromIdx + 1} / ${step.toIdx + 2}`;
      grid.appendChild(note);
      continue;
    }
    const row = makeEl('div', `docs-seq-msg${step.dashed ? ' is-dashed' : ''}`);
    const left = Math.min(step.fromIdx, step.toIdx);
    const right = Math.max(step.fromIdx, step.toIdx);
    row.style.gridColumn = `${left + 1} / ${right + 2}`;
    const dir = step.fromIdx === step.toIdx ? '↻' : step.fromIdx < step.toIdx ? '→' : '←';
    const fromName = participants[step.fromIdx]?.id ?? '';
    const toName = participants[step.toIdx]?.id ?? '';
    const badge = makeEl('span', 'docs-seq-route', `${fromName} ${dir} ${toName}`);
    const label = makeEl('span', 'docs-seq-text', step.text);
    const arrowSvg = makeSvgArrow(step.fromIdx <= step.toIdx ? 'right' : 'left', step.dashed);
    row.append(badge, label, arrowSvg);
    grid.appendChild(row);
  }

  wrap.appendChild(grid);
  return wrap;
}

function upsertNode(
  nodes: Map<string, FlowNode>,
  id: string,
  rawLabel: string | undefined,
  group: string | null,
): void {
  const cleanId = id.trim();
  if (!cleanId) return;
  const existing = nodes.get(cleanId);
  const parts = rawLabel ? splitLabelLines(rawLabel) : [];
  if (!existing) {
    nodes.set(cleanId, {
      id: cleanId,
      title: parts[0] ?? cleanId,
      lines: parts.slice(1),
      group,
    });
    return;
  }
  if (parts.length > 0 && existing.title === existing.id) {
    existing.title = parts[0] ?? existing.title;
    existing.lines = parts.slice(1);
  }
  if (!existing.group && group) existing.group = group;
}

function parseNodeToken(
  token: string,
  nodes: Map<string, FlowNode>,
  group: string | null,
): string {
  const trimmed = token.trim();
  const match = trimmed.match(/^([A-Za-z0-9_]+)(?:\[([\s\S]+)\])?$/);
  if (!match) return trimmed;
  const id = match[1] ?? trimmed;
  upsertNode(nodes, id, match[2], group);
  return id;
}

function parseFlowchart(lines: string[]): HTMLElement {
  const nodes = new Map<string, FlowNode>();
  const subgraphs: FlowSubgraph[] = [];
  const edges: FlowEdge[] = [];
  let activeSubgraph: FlowSubgraph | null = null;

  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) continue;
    if (line === 'end') {
      activeSubgraph = null;
      continue;
    }
    const subMatch = line.match(/^subgraph\s+([A-Za-z0-9_]+)(?:\[([\s\S]+)\])?$/);
    if (subMatch) {
      const id = subMatch[1] ?? `group_${subgraphs.length}`;
      const labelParts = subMatch[2] ? splitLabelLines(subMatch[2]) : [id];
      activeSubgraph = { id, title: labelParts.join(' · '), nodeIds: [] };
      subgraphs.push(activeSubgraph);
      continue;
    }
    const edgeMatch = line.match(
      /^([A-Za-z0-9_]+(?:\[(?:"[^"]*"|'[^']*'|[^\]]+)\])?)\s*(<-->|-\.->|-->)\s*(?:\|([^|]+)\|\s*)?([A-Za-z0-9_]+(?:\[(?:"[^"]*"|'[^']*'|[^\]]+)\])?)$/,
    );
    if (edgeMatch) {
      const groupId = activeSubgraph?.id ?? null;
      const from = parseNodeToken(edgeMatch[1] ?? '', nodes, groupId);
      const to = parseNodeToken(edgeMatch[4] ?? '', nodes, groupId);
      if (activeSubgraph && !activeSubgraph.nodeIds.includes(from)) activeSubgraph.nodeIds.push(from);
      if (activeSubgraph && !activeSubgraph.nodeIds.includes(to)) activeSubgraph.nodeIds.push(to);
      const arrow = edgeMatch[2] ?? '-->';
      const style: FlowEdge['style'] = arrow === '<-->' ? 'bidi' : arrow === '-.->' ? 'dashed' : 'solid';
      const label = splitLabelLines(edgeMatch[3] ?? '').join(' · ');
      edges.push({ from, to, label, style });
      continue;
    }
    const soloId = parseNodeToken(line, nodes, activeSubgraph?.id ?? null);
    if (activeSubgraph && soloId && !activeSubgraph.nodeIds.includes(soloId)) {
      activeSubgraph.nodeIds.push(soloId);
    }
  }

  const subgroupIds = new Set(subgraphs.map((s) => s.id));
  const wrap = makeEl('figure', 'docs-diagram docs-flow-diagram');
  wrap.setAttribute('data-diagram-kind', 'flowchart');

  const unitIds: string[] = [
    ...subgraphs.map((s) => s.id),
    ...[...nodes.values()].filter((n) => !n.group && !subgroupIds.has(n.id)).map((n) => n.id),
  ];
  const unitOf = (id: string): string => {
    const n = nodes.get(id);
    return n?.group ?? id;
  };

  const rank = new Map<string, number>(unitIds.map((id) => [id, 0]));
  const outNotes = new Map<string, string[]>();
  for (const edge of edges) {
    const u = unitOf(edge.from);
    const v = unitOf(edge.to);
    if (u === v || !rank.has(u) || !rank.has(v)) continue;
    if (edge.label) {
      const list = outNotes.get(u) ?? [];
      if (!list.includes(edge.label)) list.push(edge.label);
      outNotes.set(u, list);
    }
  }
  for (let pass = 0; pass < unitIds.length; pass += 1) {
    for (const edge of edges) {
      if (edge.style === 'bidi') continue;
      const u = unitOf(edge.from);
      const v = unitOf(edge.to);
      if (u === v || !rank.has(u) || !rank.has(v)) continue;
      const nextRank = Math.min(unitIds.length, (rank.get(u) ?? 0) + 1);
      if (nextRank > (rank.get(v) ?? 0)) rank.set(v, nextRank);
    }
  }

  const renderNodeCard = (node: FlowNode, extraFooters: string[], focal: boolean): HTMLElement => {
    const card = makeEl('div', `docs-flow-node${focal ? ' is-focal' : ''}`);
    card.appendChild(makeEl('div', 'docs-flow-node-title', node.title));
    for (const sub of node.lines) {
      card.appendChild(makeEl('div', 'docs-flow-node-sub', sub));
    }
    for (const note of extraFooters) {
      card.appendChild(makeEl('div', 'docs-flow-out-note', `→ ${note}`));
    }
    return card;
  };

  const byRank = new Map<number, string[]>();
  for (const uid of unitIds) {
    const r = rank.get(uid) ?? 0;
    const arr = byRank.get(r) ?? [];
    arr.push(uid);
    byRank.set(r, arr);
  }
  const sortedRanks = [...byRank.keys()].sort((a, b) => a - b);
  const maxRank = sortedRanks.length > 1 ? sortedRanks[sortedRanks.length - 1] ?? 0 : -1;

  const stage = makeEl('div', 'docs-flow-stage');
  sortedRanks.forEach((r, idx) => {
    if (idx > 0) {
      const conn = makeEl('div', 'docs-flow-connector');
      conn.appendChild(makeSvgArrow('down', false));
      stage.appendChild(conn);
    }
    const rowIds = byRank.get(r) ?? [];
    const row = makeEl('div', 'docs-flow-rank');
    row.style.setProperty('--rank-cols', String(Math.max(rowIds.length, 1)));
    const isSingleFocal = rowIds.length === 1 && r === maxRank;

    for (const uid of rowIds) {
      const sg = subgraphs.find((s) => s.id === uid);
      const notes = outNotes.get(uid) ?? [];
      if (sg) {
        const box = makeEl('section', 'docs-flow-subgraph');
        box.appendChild(makeEl('div', 'docs-flow-subgraph-title', sg.title));
        const inner = makeEl('div', 'docs-flow-subgraph-nodes');
        const childNodes = sg.nodeIds.filter((nid) => !subgroupIds.has(nid) && nodes.has(nid));
        inner.style.setProperty('--sg-cols', String(Math.max(childNodes.length, 1)));
        for (const nid of childNodes) {
          const node = nodes.get(nid);
          if (node) inner.appendChild(renderNodeCard(node, [], false));
        }
        box.appendChild(inner);
        for (const note of notes) {
          box.appendChild(makeEl('div', 'docs-flow-out-note', `↓ ${note}`));
        }
        row.appendChild(box);
      } else {
        const node = nodes.get(uid);
        if (node) row.appendChild(renderNodeCard(node, notes, isSingleFocal));
      }
    }
    stage.appendChild(row);
  });

  wrap.appendChild(stage);
  return wrap;
}

export function enhanceMermaidDiagrams(root: HTMLElement): void {
  for (const code of [...root.querySelectorAll('pre > code.language-mermaid')]) {
    const pre = code.parentElement;
    if (!pre) continue;
    const raw = (code.textContent ?? '').trim();
    const lines = raw.split(/\r?\n/);
    const first = (lines[0] ?? '').trim();
    const rendered = /^sequenceDiagram\b/i.test(first)
      ? parseSequenceDiagram(lines)
      : /^(?:flowchart|graph)\b/i.test(first)
        ? parseFlowchart(lines)
        : null;
    if (rendered) pre.replaceWith(rendered);
  }
}
