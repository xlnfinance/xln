/** From money and places to pieces and words: a pure function, so the picture holds nothing the state does not. */

import * as THREE from 'three';
import type { GraphLabel, GraphSolid } from '@xln/frontend/lib/network3d/model/graphLabels';
import { GRAPH_PALETTE, type GraphTheme } from '@xln/frontend/lib/network3d/model/graphPalette';
import { roundPiece, solidBlocks } from '@xln/frontend/lib/network3d/model/modelParts';
import { graphReserveValue } from '@xln/frontend/lib/view/panels/graph3d/graph3d-helpers';
import { MONEY_SIDE, NODE_RADIUS } from '@xln/frontend/lib/view/panels/graph3d/graph3d-stage';
import type { GraphEntityData } from '@xln/frontend/lib/view/panels/graph3d/graph3d-types';
import type { Piece } from '@xln/frontend/lib/view/panels/graph3d/table/graph3d-pieces';
import {
	labelSolids, layOutTable, tableLabels, tablePieces, tablePoints, type JurisdictionView, type TableState,
} from '@xln/frontend/lib/view/panels/graph3d/table/graph3d-table';
import { deriveShown, type Replicas } from './crowd';
import type { Spot } from './arrange';
import { shortAmount, type Scale } from './money';

export type ReserveShape = 'ingots' | 'sphere' | 'stick';
export type Standee = { id: string; name: string; look: 'person' | 'hub' | 'crowd'; spot: Spot; network: string };

export type Scene = {
	/** Another recording or another arrangement is another table: nothing glides between them. */
	key: string;
	theme: GraphTheme;
	reserves: ReserveShape;
	bars: 'close' | 'spread';
	standees: readonly Standee[];
	replicas: Replicas;
	/** Networks whose Depository is on the table. */
	plates: ReadonlySet<string>;
	scale: Scale;
	reserveToken: number;
	crowded: boolean;
	/** What the step is about; empty when it is about nothing in particular. */
	about: ReadonlySet<string>;
	/** Rings and lines: selection, pointer, disagreement. */
	marks: ReadonlyMap<string, readonly number[]>;
	/** Accounts whose amounts are written out. */
	speaks: ReadonlySet<string>;
	/** Whose names are written; a crowd's are not. */
	named: ReadonlySet<string>;
	/** Second line under a name. */
	notes: ReadonlyMap<string, string>;
};

export type Drawing = { pieces: Piece[]; labels: GraphLabel[]; solids: GraphSolid[]; outline: THREE.Vector3[] };

const banksOf = ({ standees }: Scene): GraphEntityData[] => standees.map(({ id, look, spot, name }) => ({
	id, isFed: false, position: new THREE.Vector3(spot.x, spot.y, 0), profile: { entityId: id, metadata: { name } },
	...(look === 'person' ? {} : { look }),
}));

const reserveOf = (replicas: Replicas, id: string, token: number): bigint => {
	for (const replica of replicas.values()) if (replica.entityId === id) return graphReserveValue(replica.state?.reserves, String(token));
	return 0n;
};

/** Reserves beside their owners: a ball by volume, a stick by height, both in proportion to the amount. */
function standingReserves(scene: Scene, replicas: Replicas): { pieces: Piece[]; labels: GraphLabel[]; outline: THREE.Vector3[] } {
	const held = scene.standees.map(standee => ({ standee, reserve: reserveOf(replicas, standee.id, scene.reserveToken) })).filter(({ reserve }) => reserve > 0n);
	const largest = held.reduce((most, { reserve }) => (reserve > most ? reserve : most), 1n);
	const side = MONEY_SIDE;
	const drawn = held.map(({ standee: { id, name, spot }, reserve }) => {
		const share = Number((reserve * 1_000_000n) / largest) / 1_000_000;
		const size = scene.reserves === 'sphere' ? side * 1.7 * Math.cbrt(share) : side * 7 * share;
		return { id, name, reserve, size, at: new THREE.Vector3(spot.x, spot.y + NODE_RADIUS + MONEY_SIDE, 0) };
	});
	return {
		pieces: drawn.map(({ id, size, at }): Piece => ({
			id: `reserve:${id}`, picture: JSON.stringify([scene.reserves, size, at, GRAPH_PALETTE.paper]),
			draw: () => {
				const height = Math.max(size, side * 0.04);
				const object = scene.reserves === 'sphere' ? ball(size) : solidBlocks({ length: side * 0.8, depth: side * 0.8, height }, [new THREE.Vector3()], GRAPH_PALETTE.secured);
				object.position.copy(at).setZ((scene.reserves === 'sphere' ? size : height / 2) - side / 2);
				return object;
			},
		})),
		labels: drawn.map(({ id, reserve, size, at }): GraphLabel => ({
			id: `reserve:${id}`, lines: [{ text: shortAmount(reserve, scene.reserveToken), tone: 'secured', strong: true }],
			anchor: at.clone().setZ(size * (scene.reserves === 'sphere' ? 2 : 1)), clear: side * 0.6, place: 'back', along: new THREE.Vector3(1, 0, 0), rank: 1, solid: `reserve:${id}`,
		})),
		outline: drawn.map(({ at, size }) => at.clone().setZ(size * (scene.reserves === 'sphere' ? 2 : 1))),
	};
}

const ball = (radius: number): THREE.Mesh => {
	const mesh = roundPiece(1, 1, GRAPH_PALETTE.secured);
	mesh.geometry = new THREE.SphereGeometry(Math.max(radius, 0.1), 40, 28);
	return mesh;
};

export const drawScene = (scene: Scene, replicas: Replicas): Drawing => {
	const banks = banksOf(scene);
	const names = new Map(scene.standees.map(({ id, name }) => [id, name]));
	const jurisdictions = scene.reserves !== 'ingots' ? [] : [...new Set(scene.standees.map(({ network }) => network))].filter(name => scene.plates.has(name))
		.map((name): JurisdictionView => ({ name, members: scene.standees.filter(({ network }) => network === name).map(({ id }) => id), waiting: [] }));
	const few = banks.length <= 8;
	const isAbout = (piece: string): boolean => {
		const [kind = ''] = piece.split(':', 1);
		if (scene.about.size === 0 || !few || kind === 'debt') return true;
		return kind === 'depository' ? scene.about.has('chain') : scene.about.has(piece.slice(kind.length + 1));
	};
	const state: TableState = {
		banks, bankSize: 1, replicas, jurisdictions, deriveDelta: deriveShown as TableState['deriveDelta'], unit: 1,
		lengthPerMinor: scene.scale.lengthPerMinor, longestPart: scene.scale.longest, barsMode: scene.bars, reserveToken: scene.reserveToken,
		recorded: few, turned: false, fadeOf: piece => (isAbout(piece) ? 0 : 0.6), subject: null, marks: scene.marks,
	};
	const table = layOutTable(state);
	const beside = scene.reserves === 'ingots' ? { pieces: [], labels: [], outline: [] } : standingReserves(scene, replicas);
	const words = {
		nameOf: (id: string) => names.get(id) ?? id.slice(0, 8),
		amount: (token: number, minor: bigint) => shortAmount(minor, token),
		noteFor: (id: string) => scene.notes.get(id) ?? '',
		headingOf: (name: string) => ({ title: name.split(' · '), note: [] }),
		reserveChanges: new Map(),
		speaks: (account: string) => scene.speaks.has(account),
		reserveAmounts: true,
		everyPart: false,
	};
	return {
		pieces: [...tablePieces(table), ...beside.pieces],
		labels: [...tableLabels(table, words).filter(({ id }) => !/^(bank|on):/.test(id) || scene.named.has(id.slice(id.indexOf(':') + 1)))
			.map(label => (/^depository:.*:0x/.test(label.id) ? { ...label, tied: { along: 24, out: 48 } } : label.id.startsWith('debt:') ? { ...label, tied: { along: 72, out: 100 } } : label)), ...beside.labels],
		// In a crowd a name lies over the rows of its own hub sooner than far away from it.
		solids: labelSolids(table).filter(({ id }) => !scene.crowded || !id.startsWith('account:')),
		outline: [...tablePoints(table), ...beside.outline],
	};
};
