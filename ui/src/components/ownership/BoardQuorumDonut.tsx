import type { BoardDirectorDraft } from '../../runtime/financial/boardroom';

const SEAT_COLORS = [
  'var(--accent, #16a34a)',
  '#3b82f6',
  '#8b5cf6',
  '#f59e0b',
  '#06b6d4',
  '#ec4899',
  '#14b8a6',
  '#f97316',
] as const;

const parsePositiveWeight = (raw: string): bigint => {
  try {
    const value = BigInt(raw.trim() || '0');
    return value > 0n ? value : 0n;
  } catch {
    return 0n;
  }
};

const shortSeat = (address: string, index: number): string => {
  if (index === 0) return 'You';
  const trimmed = address.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  return `Signer ${index + 1}`;
};

const polar = (cx: number, cy: number, r: number, angleDeg: number): [number, number] => {
  const rad = (angleDeg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
};

const arcPath = (cx: number, cy: number, r: number, startDeg: number, endDeg: number): string => {
  const sweep = Math.min(359.999, Math.max(0, endDeg - startDeg));
  if (sweep <= 0) return '';
  const [x1, y1] = polar(cx, cy, r, startDeg);
  const [x2, y2] = polar(cx, cy, r, startDeg + sweep);
  const large = sweep > 180 ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
};

/** Coinbase-grade circular board diagram starting at 12 o'clock with quorum arc marker. */
export function BoardQuorumDonut({
  directors,
  thresholdText,
}: {
  directors: readonly BoardDirectorDraft[];
  thresholdText: string;
}) {
  const weights = directors.map(seat => parsePositiveWeight(seat.weight));
  const total = weights.reduce((sum, w) => sum + w, 0n);
  const parsedThreshold = parsePositiveWeight(thresholdText);
  const validThreshold = total > 0n && parsedThreshold > 0n && parsedThreshold <= total;
  const threshold = validThreshold ? parsedThreshold : 0n;
  const pct = total > 0n && threshold > 0n ? Math.round((Number(threshold) / Number(total)) * 100) : 0;

  const size = 168;
  const cx = size / 2;
  const cy = size / 2;
  const ringR = 58;
  const majorityR = 71;
  const ringStroke = 12;
  const majorityStroke = 3.5;
  const gapDeg = directors.length > 1 ? 2.5 : 0;
  const capDeg = (stroke: number, r: number): number => ((stroke / 2 / r) * 180) / Math.PI;
  const seatTrim = gapDeg / 2 + (directors.length > 1 ? capDeg(ringStroke, ringR) : 0);

  let cursor = -90; // 12 o'clock top anchor
  const segments = directors.map((seat, idx) => {
    const w = weights[idx] ?? 0n;
    const shareDeg = total > 0n ? (Number(w) / Number(total)) * 360 : 0;
    const effectiveGap = shareDeg > gapDeg ? gapDeg : shareDeg * 0.25;
    const roundCap = shareDeg > 2 * seatTrim;
    const edge = roundCap ? seatTrim : effectiveGap / 2;
    const start = cursor + edge;
    const end = cursor + shareDeg - edge;
    cursor += shareDeg;
    return {
      idx,
      label: shortSeat(seat.address, idx),
      weight: w,
      pct: total > 0n ? Math.round((Number(w) / Number(total)) * 100) : 0,
      color: SEAT_COLORS[idx % SEAT_COLORS.length] ?? SEAT_COLORS[0],
      roundCap,
      d: shareDeg > 0 ? arcPath(cx, cy, ringR, start, end) : '',
    };
  });

  const majoritySpan = total > 0n ? (Number(threshold) / Number(total)) * 360 : 0;
  const majorityCapTrim = threshold > 0n && threshold < total ? capDeg(majorityStroke, majorityR) : 0;
  const majorityRound = majoritySpan > 2 * majorityCapTrim;
  const majorityEnd = -90 + majoritySpan;
  const majorityArc =
    threshold > 0n
      ? arcPath(
          cx,
          cy,
          majorityR,
          -90 + (majorityRound ? majorityCapTrim : 0),
          majorityEnd - (majorityRound ? majorityCapTrim : 0),
        )
      : '';
  const [tickInnerX, tickInnerY] = polar(cx, cy, ringR - 9, majorityEnd);
  const [tickOuterX, tickOuterY] = polar(cx, cy, majorityR + 5, majorityEnd);

  return (
    <div className="quorum-card" data-testid="formation-board-donut">
      <div className="quorum-visual">
        <svg viewBox={`0 0 ${size} ${size}`} className="quorum-svg" role="img" aria-label={`Board quorum ${threshold} of ${total}`}>
          <circle cx={cx} cy={cy} r={ringR} className="quorum-track" />
          <circle cx={cx} cy={cy} r={majorityR} className="quorum-outer-track" />
          {/* 12 o'clock origin anchor */}
          <line x1={cx} y1={cy - majorityR - 5} x2={cx} y2={cy - ringR + 9} className="quorum-origin-tick" />
          {segments.map(seg =>
            seg.d ? (
              <path
                key={seg.idx}
                d={seg.d}
                fill="none"
                stroke={seg.color}
                strokeWidth={ringStroke}
                strokeLinecap={seg.roundCap ? 'round' : 'butt'}
              />
            ) : null,
          )}
          {majorityArc ? (
            <path
              d={majorityArc}
              fill="none"
              className="quorum-majority-arc"
              strokeWidth={majorityStroke}
              strokeLinecap={majorityRound ? 'round' : 'butt'}
            />
          ) : null}
          {threshold > 0n && (
            <line
              x1={tickInnerX.toFixed(2)}
              y1={tickInnerY.toFixed(2)}
              x2={tickOuterX.toFixed(2)}
              y2={tickOuterY.toFixed(2)}
              className="quorum-threshold-tick"
            />
          )}
        </svg>
        <div className="quorum-center">
          <strong className="num">{validThreshold ? `${threshold} / ${total}` : '—'}</strong>
          <span>{validThreshold ? `${pct}% quorum` : 'set weights'}</span>
        </div>
      </div>
      <div className="quorum-legend">
        <p className="quorum-headline">
          {!validThreshold
            ? 'Enter votes above zero'
            : directors.length === 1
              ? '1 signer decides alone'
              : `${directors.length} signers · ${threshold} of ${total} votes needed`}
        </p>
        <ul className="quorum-pills">
          {segments.map(seg => (
            <li key={seg.idx}>
              <span className="quorum-dot" style={{ background: seg.color }} />
              <span className="quorum-label">{seg.label}</span>
              <span className="quorum-weight num">{seg.weight.toString()} ({seg.pct}%)</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
