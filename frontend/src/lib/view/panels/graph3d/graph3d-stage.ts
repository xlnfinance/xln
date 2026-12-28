/**
 * The proportions of the scale model. There is one money scale: a USDC in a reserve, in a
 * collateral and in a debt has the same length and the same thickness everywhere, so 500,000
 * looks the same in the Depository and in an account, and in every chapter.
 */
import * as THREE from 'three';
import type { LabelType } from '#lib/network3d/model/graphLabels.ts';

/** World span the proportions are tuned for: the Alice–Hub–Bob line. */
const REFERENCE_SPAN = 80;

/** Side of the square cross-section of every block of money. */
export const MONEY_SIDE = 4.4;
export const NODE_RADIUS = 4.6;

/** Length of one million USDC, and of its worth in WETH at the demo's 3,000 USDC per WETH. */
export const FULL_LENGTH = 36;
const FULL_AMOUNT: Readonly<Record<string, number>> = { USDC: 1_000_000, USDT: 1_000_000, DAI: 1_000_000, WETH: 1_000_000 / 3_000 };

/** One stage unit: 1 for the reference span, proportionally larger or smaller otherwise. */
export function stageUnit(positions: readonly THREE.Vector3[]): number {
  if (positions.length < 2) return 1;
  const span = new THREE.Box3().setFromPoints([...positions]).getSize(new THREE.Vector3()).length();
  return Math.min(3, Math.max(0.5, span / REFERENCE_SPAN));
}

export type StageToken = { tokenId: number; symbol: string; decimals: number };

/**
 * Model units per minor unit, by token. A recorded chapter refuses a token without an agreed
 * worth; the live network draws it as if one were worth one USDC.
 */
export function moneyScale(tokens: readonly StageToken[], unit: number, recorded: boolean): Map<number, number> {
  return new Map(tokens.map((token) => {
    const amount = FULL_AMOUNT[token.symbol.toUpperCase()] ?? (recorded ? undefined : 1_000_000);
    if (amount === undefined) throw new Error(`GRAPH_MONEY_SCALE_MISSING:${token.symbol}`);
    return [token.tokenId, (FULL_LENGTH * unit) / (amount * 10 ** token.decimals)];
  }));
}

/**
 * The longest bar: two and a half million USDC. The live network knows credit of a hundred billion;
 * its bar would be longer than any picture and, cut into pieces for the words, larger than any memory.
 */
export const LONGEST_PART = FULL_LENGTH * 2.5;

/** Length of one full block in the Depository: half a million USDC. */
export const RESERVE_BLOCK_LENGTH = FULL_LENGTH / 2;

/** Words on the model in CSS pixels: larger on a projector and in a close-up, never below what a phone needs. */
export function stageType(canvasWidth: number, scale: number, closeUp: boolean): LabelType {
  if (canvasWidth < 360) return { strong: 12 * scale, plain: 12 * scale };
  const strong = Math.min(34, Math.max(14, canvasWidth * (closeUp ? 0.0153 : 0.0118)));
  return { strong: strong * scale, plain: Math.max(canvasWidth < 700 ? 12.5 : 14, strong * 0.88) * scale };
}
