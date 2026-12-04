import { entityWorldPos, jPlaneElevation, projectPoint } from './camera';
import { rcpanBounds } from './engine';
import type { AccountEdge, CameraState, EntityNode, JurisdictionId, ProjectedPoint, Selection, UniverseState, Vec3 } from './types';

export type RenderOptions = {
	readonly selection: Selection;
	readonly pendingSourceId: string | null;
	readonly presentationMode: boolean;
};

const C = {
	bg: '#000000', silver: '#E2E8F0', gold: '#F5A623', emerald: '#22C55E', crimson: '#EF4444',
	mono: '600 10.5px "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
	label: '500 11.5px "Inter", -apple-system, BlinkMacSystemFont, sans-serif',
};

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

function fmtCompact(v: number): string {
	const s = v < 0 ? '−' : '';
	const a = Math.abs(v);
	return a >= 1_000_000 ? `${s}$${(a / 1_000_000).toFixed(1)}M` : a >= 1_000 ? `${s}$${(a / 1_000).toFixed(a % 1_000 === 0 ? 0 : 1)}k` : `${s}$${a}`;
}

function tracePoly(ctx: CanvasRenderingContext2D, center: Vec3, r: number, sides: number, rot: number, cam: CameraState, w: number, h: number): ProjectedPoint[] {
	const pts: ProjectedPoint[] = [];
	ctx.beginPath();
	for (let i = 0; i < sides; i++) {
		const a = rot + (i / sides) * Math.PI * 2;
		const p = projectPoint({ x: center.x + Math.cos(a) * r, y: center.y, z: center.z + Math.sin(a) * r }, cam, w, h);
		pts.push(p);
		if (i === 0) ctx.moveTo(p.x, p.y);
		else ctx.lineTo(p.x, p.y);
	}
	ctx.closePath();
	return pts;
}

function drawLine3D(ctx: CanvasRenderingContext2D, a: Vec3, b: Vec3, cam: CameraState, w: number, h: number): void {
	const pa = projectPoint(a, cam, w, h);
	const pb = projectPoint(b, cam, w, h);
	if (!pa.visible || !pb.visible) return;
	ctx.beginPath();
	ctx.moveTo(pa.x, pa.y);
	ctx.lineTo(pb.x, pb.y);
	ctx.stroke();
}

function drawJPlane(ctx: CanvasRenderingContext2D, j: JurisdictionId, cam: CameraState, w: number, h: number): void {
	const y = jPlaneElevation(j);
	const isEth = j === 'ethereum';
	const [hx, hz] = isEth ? [5.6, 3.9] : [5.2, 3.5];
	const corners = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]].map(([cx, cz]) => projectPoint({ x: cx ?? 0, y, z: cz ?? 0 }, cam, w, h));
	if (corners.some(p => !p.visible)) return;

	ctx.save();
	ctx.beginPath();
	corners.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
	ctx.closePath();
	ctx.fillStyle = isEth ? 'rgba(148,163,184,0.03)' : 'rgba(214,168,102,0.025)';
	ctx.fill();
	ctx.strokeStyle = isEth ? 'rgba(148,163,184,0.17)' : 'rgba(214,168,102,0.17)';
	ctx.lineWidth = 1;
	ctx.stroke();

	ctx.strokeStyle = isEth ? 'rgba(148,163,184,0.055)' : 'rgba(214,168,102,0.05)';
	for (let gx = -4; gx <= 4; gx += 2) drawLine3D(ctx, { x: gx, y, z: -hz }, { x: gx, y, z: hz }, cam, w, h);
	for (let gz = -2; gz <= 2; gz += 2) drawLine3D(ctx, { x: -hx, y, z: gz }, { x: hx, y, z: gz }, cam, w, h);
	for (const r of [1.8, 3.2]) {
		tracePoly(ctx, { x: 0, y, z: 0 }, r, 36, 0, cam, w, h);
		ctx.strokeStyle = isEth ? 'rgba(148,163,184,0.075)' : 'rgba(214,168,102,0.075)';
		ctx.stroke();
	}

	const accent = isEth ? 'rgba(203,213,225,0.52)' : 'rgba(230,194,138,0.52)';
	ctx.font = C.mono; ctx.textAlign = 'center'; ctx.fillStyle = accent;
	for (const [label, ax] of [['Depository.sol', -3.1], ['Court.sol', 0], ['ClauseEvaluator.sol', 3.1]] as const) {
		const p = projectPoint({ x: ax, y, z: hz - 0.55 }, cam, w, h);
		if (!p.visible) continue;
		ctx.fillRect(p.x - 3, p.y - 3, 6, 6);
		ctx.fillText(label, p.x, p.y + 13);
	}
	const tag = projectPoint({ x: -hx + 0.35, y, z: -hz + 0.45 }, cam, w, h);
	ctx.textAlign = 'left'; ctx.fillText(isEth ? 'J-PLANE · ETHEREUM (EVM)' : 'J-PLANE · TRON (TVM)', tag.x, tag.y);
	ctx.restore();
}

function drawEdge(ctx: CanvasRenderingContext2D, edge: AccountEdge, entities: Map<string, EntityNode>, selected: boolean, cam: CameraState, w: number, h: number): void {
	const left = entities.get(edge.leftId);
	const right = entities.get(edge.rightId);
	if (!left || !right) return;
	const pA = projectPoint(entityWorldPos(left), cam, w, h);
	const pB = projectPoint(entityWorldPos(right), cam, w, h);
	if (!pA.visible || !pB.visible) return;
	const [dx, dy] = [pB.x - pA.x, pB.y - pA.y];
	const len = Math.hypot(dx, dy);
	if (len < 16) return;
	const trim = Math.min(26, len * 0.16);
	const [ux, uy] = [dx / len, dy / len];
	const [ax, ay, bx, by] = [pA.x + ux * trim, pA.y + uy * trim, pB.x - ux * trim, pB.y - uy * trim];
	const b = rcpanBounds(edge);
	const pt = (t: number): readonly [number, number] => [lerp(ax, bx, t), lerp(ay, by, t)];
	const seg = (x0: number, y0: number, x1: number, y1: number): void => { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };

	ctx.save();
	ctx.lineCap = 'round';
	ctx.strokeStyle = selected ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.14)';
	ctx.lineWidth = selected ? 6 : 4;
	seg(ax, ay, bx, by);

	ctx.strokeStyle = C.gold; ctx.lineWidth = selected ? 3.2 : 2.2; ctx.setLineDash([5, 4]);
	if (edge.leftCreditLimit > 0 && b.collateralStart > 0.01) { const [cx, cy] = pt(b.collateralStart); seg(ax, ay, cx, cy); }
	if (edge.rightCreditLimit > 0 && b.collateralEnd < 0.99) { const [cx, cy] = pt(b.collateralEnd); seg(cx, cy, bx, by); }
	ctx.setLineDash([]);

	if (edge.collateral > 0) {
		const [c0x, c0y] = pt(b.collateralStart);
		const [c1x, c1y] = pt(b.collateralEnd);
		ctx.strokeStyle = edge.disputed ? C.crimson : edge.exited ? C.emerald : selected ? '#FFFFFF' : C.silver;
		ctx.lineWidth = selected ? 4.4 : 3.2;
		seg(c0x, c0y, c1x, c1y);
	}

	const [mx, my] = pt(b.normalizedDelta);
	const col = edge.disputed ? C.crimson : edge.exited ? C.emerald : (edge.delta < 0 || edge.delta > edge.collateral) ? C.gold : '#FFFFFF';
	const r = selected ? 6.2 : 4.8;
	ctx.save(); ctx.translate(mx, my); ctx.rotate(Math.PI / 4); ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = selected ? 14 : 8;
	ctx.fillRect(-r * 0.72, -r * 0.72, r * 1.44, r * 1.44);
	ctx.restore();

	ctx.font = C.mono; ctx.textAlign = 'center'; ctx.fillStyle = selected ? '#FFFFFF' : 'rgba(226,232,240,0.58)';
	ctx.fillText(`Δ ${fmtCompact(edge.delta)} · h${edge.frameHeight}`, (ax + bx) * 0.5 - uy * 15, (ay + by) * 0.5 + ux * 15);
	ctx.restore();
}

function drawNode(ctx: CanvasRenderingContext2D, e: EntityNode, selected: boolean, pending: boolean, clock: number, cam: CameraState, w: number, h: number): void {
	const base = entityWorldPos(e);
	if (!projectPoint(base, cam, w, h).visible) return;
	const isHub = e.role === 'hub';
	const isMono = e.role === 'exchange' || e.role === 'bank';
	const sides = isHub ? 8 : isMono ? 6 : 24;
	const rad = isHub ? 0.52 : isMono ? 0.44 : 0.34;
	const top: Vec3 = { x: base.x, y: base.y + (isHub ? 0.42 : isMono ? 0.34 : 0.11), z: base.z };
	const rot = isHub ? Math.PI / 8 : 0;

	ctx.save();
	if (selected || pending) {
		tracePoly(ctx, base, rad * 1.48 * (1 + Math.sin(clock * 4.5) * 0.08), 30, 0, cam, w, h);
		ctx.strokeStyle = pending ? C.gold : 'rgba(255,255,255,0.82)';
		ctx.lineWidth = 1.4;
		ctx.stroke();
	}
	tracePoly(ctx, base, rad * 1.24, 30, 0, cam, w, h);
	ctx.strokeStyle = !e.online ? 'rgba(239,68,68,0.55)' : e.isWatchtower ? 'rgba(34,197,94,0.58)' : e.jurisdiction === 'tron' ? 'rgba(245,166,35,0.34)' : 'rgba(226,232,240,0.25)';
	ctx.lineWidth = 1.1;
	if (!e.online) ctx.setLineDash([4, 4]);
	ctx.stroke();
	ctx.setLineDash([]);

	const botPts = tracePoly(ctx, base, rad, sides, rot, cam, w, h);
	ctx.fillStyle = e.online ? 'rgba(14,18,24,0.94)' : 'rgba(22,10,12,0.78)'; ctx.fill();
	ctx.strokeStyle = e.online ? 'rgba(226,232,240,0.34)' : 'rgba(239,68,68,0.45)'; ctx.stroke();

	const topPts = tracePoly(ctx, top, rad * 0.92, sides, rot, cam, w, h);
	ctx.fillStyle = !e.online ? 'rgba(40,14,18,0.86)' : isHub ? 'rgba(34,42,54,0.96)' : isMono ? 'rgba(26,32,40,0.95)' : 'rgba(20,24,30,0.95)'; ctx.fill();
	ctx.strokeStyle = !e.online ? C.crimson : e.isWatchtower ? C.emerald : selected ? '#FFFFFF' : 'rgba(226,232,240,0.72)';
	ctx.lineWidth = selected ? 1.8 : 1.25; ctx.stroke();

	if (isHub || isMono) {
		ctx.strokeStyle = e.online ? 'rgba(226,232,240,0.22)' : 'rgba(239,68,68,0.28)'; ctx.lineWidth = 0.9;
		for (let i = 0; i < sides; i++) {
			const [bp, tp] = [botPts[i], topPts[i]];
			if (bp && tp) { ctx.beginPath(); ctx.moveTo(bp.x, bp.y); ctx.lineTo(tp.x, tp.y); ctx.stroke(); }
		}
	}

	const tc = projectPoint(top, cam, w, h);
	ctx.fillStyle = !e.online ? C.crimson : e.isWatchtower ? C.emerald : isHub ? C.gold : '#FFFFFF';
	ctx.beginPath(); ctx.arc(tc.x, tc.y, isHub ? 3.4 : 2.6, 0, Math.PI * 2); ctx.fill();
	ctx.textAlign = 'center'; ctx.font = C.label; ctx.fillStyle = e.online ? '#F8FAFC' : 'rgba(248,113,113,0.88)';
	ctx.fillText(e.label, tc.x, tc.y - 16);
	ctx.font = C.mono; ctx.fillStyle = e.online ? 'rgba(148,163,184,0.86)' : C.crimson;
	ctx.fillText(e.online ? `${e.hankoThreshold} · ${fmtCompact(e.reserveUsd)}` : 'OFFLINE', tc.x, tc.y - 4);
	ctx.restore();
}

function drawEffects(ctx: CanvasRenderingContext2D, state: UniverseState, entities: Map<string, EntityNode>, cam: CameraState, w: number, h: number): void {
	for (const beam of state.beams) {
		const edge = state.accounts.find(a => a.id === beam.edgeId);
		if (!edge) continue;
		const l = entities.get(edge.leftId);
		const r = entities.get(edge.rightId);
		if (!l || !r) continue;
		const pL = entityWorldPos(l);
		const pR = entityWorldPos(r);
		const pTop = projectPoint({ x: (pL.x + pR.x) * 0.5, y: (pL.y + pR.y) * 0.5, z: (pL.z + pR.z) * 0.5 }, cam, w, h);
		const pBot = projectPoint({ x: beam.kind === 'cheat-rescue' ? 0 : -3.1, y: jPlaneElevation(beam.jurisdiction), z: beam.jurisdiction === 'ethereum' ? 3.35 : 2.95 }, cam, w, h);
		if (!pTop.visible || !pBot.visible) continue;
		const isRescue = beam.kind === 'cheat-rescue';
		const col = isRescue && beam.progress < 0.52 ? C.crimson : C.emerald;
		const ext = Math.min(1, beam.progress * 2.4);

		ctx.save();
		ctx.shadowColor = col; ctx.shadowBlur = 18; ctx.strokeStyle = col; ctx.lineWidth = 2.6;
		ctx.beginPath(); ctx.moveTo(pTop.x, pTop.y); ctx.lineTo(lerp(pTop.x, pBot.x, ext), lerp(pTop.y, pBot.y, ext)); ctx.stroke();
		if (beam.progress > 0.35) {
			const wv = (beam.progress - 0.35) / 0.65;
			ctx.globalAlpha = Math.max(0, 1 - wv);
			ctx.beginPath(); ctx.arc(pBot.x, pBot.y, 8 + wv * 34, 0, Math.PI * 2); ctx.stroke();
		}
		if (isRescue && beam.progress >= 0.45 && beam.watchtowerId) {
			const wt = entities.get(beam.watchtowerId);
			if (wt) {
				const pt = projectPoint(entityWorldPos(wt), cam, w, h);
				ctx.globalAlpha = 0.92; ctx.strokeStyle = C.emerald; ctx.shadowColor = C.emerald; ctx.lineWidth = 2.2;
				ctx.beginPath(); ctx.moveTo(pt.x, pt.y); ctx.lineTo(pBot.x, pBot.y); ctx.stroke();
			}
		}
		ctx.globalAlpha = 1; ctx.shadowBlur = 0; ctx.font = C.mono; ctx.textAlign = 'center'; ctx.fillStyle = col;
		const gas = `${(beam.gasUsed / 1_000_000).toFixed(2)}M GAS`;
		ctx.fillText(isRescue ? (beam.progress < 0.52 ? `STALE h=${beam.staleHeight} → Court.sol` : `RESCUED h=${beam.honestHeight} · ${gas}`) : `EXIT h=${beam.honestHeight} · ${gas}`, pBot.x, pBot.y - 12);
		ctx.restore();
	}

	for (const p of state.pulses) {
		if (p.delaySec > 0) continue;
		const a = entities.get(p.fromId);
		const b = entities.get(p.toId);
		if (!a || !b) continue;
		const pa = entityWorldPos(a);
		const pb = entityWorldPos(b);
		const t = Math.max(0, Math.min(1, p.progress));
		const cur = projectPoint({ x: lerp(pa.x, pb.x, t), y: lerp(pa.y, pb.y, t), z: lerp(pa.z, pb.z, t) }, cam, w, h);
		if (!cur.visible) continue;
		const col = p.color === 'emerald' ? C.emerald : p.color === 'gold' ? C.gold : C.silver;
		ctx.save();
		for (let i = 1; i <= 5; i++) {
			const tt = Math.max(0, t - i * 0.032);
			const tp = projectPoint({ x: lerp(pa.x, pb.x, tt), y: lerp(pa.y, pb.y, tt), z: lerp(pa.z, pb.z, tt) }, cam, w, h);
			ctx.fillStyle = col; ctx.globalAlpha = 0.45 * (1 - i / 6);
			ctx.beginPath(); ctx.arc(tp.x, tp.y, 4.5 - i * 0.65, 0, Math.PI * 2); ctx.fill();
		}
		ctx.globalAlpha = 1; ctx.shadowColor = col; ctx.shadowBlur = 18; ctx.fillStyle = '#FFFFFF';
		ctx.beginPath(); ctx.arc(cur.x, cur.y, 4.4, 0, Math.PI * 2); ctx.fill();
		ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
		ctx.shadowBlur = 0; ctx.font = C.mono; ctx.textAlign = 'center'; ctx.fillStyle = col;
		ctx.fillText(p.label, cur.x, cur.y - 12);
		ctx.restore();
	}

	for (const br of state.bridges) {
		const a = entities.get(br.fromEntityId);
		const b = entities.get(br.toEntityId);
		if (!a || !b) continue;
		const pa = projectPoint(entityWorldPos(a), cam, w, h);
		const pb = projectPoint(entityWorldPos(b), cam, w, h);
		if (!pa.visible || !pb.visible) continue;
		ctx.save();
		ctx.globalAlpha = Math.max(0.2, Math.sin(Math.min(1, br.progress) * Math.PI));
		ctx.strokeStyle = C.emerald; ctx.lineWidth = 2; ctx.setLineDash([4, 4]);
		ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke();
		ctx.setLineDash([]); ctx.font = C.mono; ctx.textAlign = 'center'; ctx.fillStyle = C.emerald;
		ctx.fillText(br.label, (pa.x + pb.x) * 0.5, (pa.y + pb.y) * 0.5 - 8);
		ctx.restore();
	}
}

export function renderUniverse(ctx: CanvasRenderingContext2D, w: number, h: number, state: UniverseState, cam: CameraState, opt: RenderOptions): void {
	ctx.fillStyle = C.bg; ctx.fillRect(0, 0, w, h);
	const grad = ctx.createRadialGradient(w * 0.5, h * 0.48, 20, w * 0.5, h * 0.48, Math.max(w, h) * 0.58);
	grad.addColorStop(0, 'rgba(30,41,59,0.14)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
	ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);

	drawJPlane(ctx, 'tron', cam, w, h);
	drawJPlane(ctx, 'ethereum', cam, w, h);

	const map = new Map<string, EntityNode>();
	for (const e of state.entities) {
		map.set(e.id, e);
		ctx.save();
		ctx.setLineDash([2, 5]);
		ctx.strokeStyle = e.jurisdiction === 'ethereum' ? 'rgba(148,163,184,0.18)' : 'rgba(214,168,102,0.2)';
		ctx.lineWidth = 1;
		drawLine3D(ctx, entityWorldPos(e), { x: e.x, y: jPlaneElevation(e.jurisdiction), z: e.z }, cam, w, h);
		ctx.restore();
	}

	for (const edge of state.accounts) {
		drawEdge(ctx, edge, map, opt.selection?.kind === 'account' && opt.selection.id === edge.id, cam, w, h);
	}
	const sorted = state.entities.map(e => ({ e, d: projectPoint(entityWorldPos(e), cam, w, h).depth })).sort((a, b) => b.d - a.d);
	for (const { e } of sorted) {
		drawNode(ctx, e, opt.selection?.kind === 'entity' && opt.selection.id === e.id, opt.pendingSourceId === e.id, state.clockSec, cam, w, h);
	}
	drawEffects(ctx, state, map, cam, w, h);
}
