/**
 * AccountBarRenderer - 3D visualization of bilateral account capacity
 *
 * Renders the 7-region capacity visualization:
 * [our_unused_credit][our_collateral][their_used_credit] |DELTA| [our_used_credit][their_collateral][their_unused_credit]
 *
 * Two modes:
 * - Close: All bars stacked at centerline with yellow delta separator
 * - Spread: Bars extend from each entity with gap in middle
 */

import * as THREE from 'three';
import { toDerivedAccountData, type DerivedAccountData } from './derivedAccount';
import { requireTokenDecimals } from '#lib/components/Entity/token-metadata.ts';
import type { Delta } from '@xln/core/node/api/public/runtime-module';
import {
  accountAnnotationLines,
  createAccountAnnotation,
  resolveAnnotationAnchor,
  type AccountAnnotationContext,
} from './timeline/accountAnnotation';

/** Minimal endpoint shape the bars need. Structurally satisfied by GraphEntityData. */
export interface BarEndpoint {
  id: string;
  position: THREE.Vector3;
}

export interface AccountBarVisual {
  glowColor: string | null;
  glowSide: string | null;
  glowIntensity: number;
  isDashed: boolean;
  pulseSpeed: number;
}

export interface DisputeInfo {
  startedByLeft: boolean;
  disputeTimeout: number;
  initialNonce: number;
}

export interface AccountBarSettings {
  barsMode: 'close' | 'spread';
  portfolioScale: number;
  /** Thickness multiplier: a projector needs bars that read from the back of the room. */
  barRadiusScale?: number | undefined;
  /**
   * Visual units per token minor unit, by token. A presentation sizes bars to the network on
   * stage instead of the fixed "1M tokens = 10 units" rule; a token absent here draws nothing.
   */
  capacityScale?: ReadonlyMap<number, number> | null | undefined;
  desyncDetected?: boolean | undefined; // Bilateral consensus in progress
  bilateralState?: AccountBarVisual | null | undefined; // Visual state from consensus
  dispute?: DisputeInfo | null | undefined; // Active dispute info
  /** Presentation: state the bars' numbers in words above the account. */
  annotation?: AccountAnnotationContext | null | undefined;
}

export interface AccountSegments {
  outOwnCredit: number;    // our unused credit (pink wireframe)
  inCollateral: number;     // our collateral (green solid)
  outPeerCredit: number;    // their used credit (red wireframe)
  inOwnCredit: number;      // our used credit (red wireframe)
  outCollateral: number;    // their collateral (green solid)
  inPeerCredit: number;     // their unused credit (pink wireframe)
}

/**
 * Canonical RCPAN bar palette:
 * - secured: emerald green (collateral locked in Depository.sol)
 * - unsecured: coral red (credit in use — counterparty risk)
 * - availableCredit: cool slate (unused credit room)
 */
export const BAR_COLORS = {
  availableCredit: 0x64748b,
  secured: 0x22c55e,
  unsecured: 0xef4444,
} as const;

/** The delta marker: where net ownership between the two parties currently sits. */
export const DELTA_MARKER_COLOR = 0xffffff;

/** Amber contest sleeve around an account with an open on-chain dispute. */
export const DISPUTE_SLEEVE_COLOR = 0xf59e0b;

/** Deep crimson bar for unpaid obligations queued on-chain in Depository.sol. */
export const ONCHAIN_DEBT_COLOR = 0xb91c1c;

/**
 * Create account capacity bars for a bilateral account (multi-token parallel bars)
 * @param parent - Object the bars attach to. MUST be the same object the caller detaches
 *                 them from later (the graph world group), otherwise removal is a no-op
 *                 and every rebuild leaks a bar group into the scene.
 * @param deltas - Map of all token deltas for this account
 * @param fromIsLeft - whether fromEntity is the LEFT entity (smaller entityId)
 * @param xlnFunctions - XLN runtime functions (needed for deriveDelta)
 */
export function createAccountBars(
  parent: THREE.Object3D,
  fromEntity: BarEndpoint,
  toEntity: BarEndpoint,
  deltas: Map<number, Delta>,
  fromIsLeft: boolean,
  settings: AccountBarSettings,
  getEntitySize: (entityId: string, tokenId: number) => number,
  xlnFunctions: {
    deriveDelta(delta: Delta, isLeft: boolean): Partial<Record<keyof DerivedAccountData, unknown>>;
    getTokenInfo(tokenId: number): { decimals: number } | undefined;
  } | null | undefined,
): THREE.Group {
  const group = new THREE.Group();

  // Sort tokens for consistent ordering across all accounts
  const sortedTokenIds = Array.from(deltas.keys()).sort((a, b) => a - b);
  if (sortedTokenIds.length === 0) {
    console.warn('[AccountBars] No tokens in account deltas');
    return group; // Empty group
  }

  // Calculate bar dimensions
  const barHeight = 0.08;
  const direction = new THREE.Vector3().subVectors(toEntity.position, fromEntity.position);
  const normalizedDirection = direction.clone().normalize();

  // Calculate perpendicular vector for parallel bar layout
  const perpendicular = calculatePerpendicularVector(normalizedDirection);

  // Auto-scale bar radius for many tokens
  const tokenCount = sortedTokenIds.length;
  const baseRadius = barHeight * 2.5 * (settings.barRadiusScale ?? 1);  // Original barRadius = 0.2
  const adjustedRadius = tokenCount > 4 ? baseRadius * Math.min(1.0, 4 / tokenCount) : baseRadius;
  const adjustedDiameter = adjustedRadius * 2;

  // Calculate total width and start offset for centering
  const totalWidth = tokenCount * adjustedDiameter;
  const startOffset = -(totalWidth / 2) + (adjustedDiameter / 2);

  // Create bars for each token with perpendicular offset
  for (let i = 0; i < tokenCount; i++) {
    const tokenId = sortedTokenIds[i]!;  // Safe: i < tokenCount guarantees element exists
    const delta = deltas.get(tokenId);

    if (!delta || !xlnFunctions?.deriveDelta) {
      console.warn(`[AccountBars] Missing delta or deriveDelta for token ${tokenId}`);
      continue;
    }

    // Derive capacity data for this token and convert BigInt to number
    const tokenDecimals = requireTokenDecimals(
      xlnFunctions.getTokenInfo?.(tokenId)?.decimals,
      `token:${tokenId}`,
    );
    const fromDerived = toDerivedAccountData(xlnFunctions.deriveDelta(delta, fromIsLeft));
    const toDerived = toDerivedAccountData(xlnFunctions.deriveDelta(delta, !fromIsLeft));

    // Calculate perpendicular offset for this token's bars
    const offset = startOffset + (i * adjustedDiameter);
    const perpendicularOffset = perpendicular.clone().multiplyScalar(offset);

    // Create token-specific bar group
    const tokenBarGroup = createTokenBars(
      fromEntity,
      toEntity,
      normalizedDirection,
      fromDerived,
      toDerived,
      fromIsLeft,
      settings,
      getEntitySize,
      tokenId,
      tokenDecimals,
      adjustedRadius,
    );

    // Apply perpendicular offset to position this token's bars
    tokenBarGroup.position.copy(perpendicularOffset);
    group.add(tokenBarGroup);
  }

  // One dispute indicator per account: the dispute freezes the whole account, every token.
  if (settings.dispute) {
    group.add(createDisputeIndicator(fromEntity, toEntity, adjustedRadius));
  }

  if (settings.annotation) {
    const [leftId, rightId] = fromIsLeft ? [fromEntity.id, toEntity.id] : [toEntity.id, fromEntity.id];
    const lines = accountAnnotationLines(leftId, rightId, deltas, settings.annotation);
    if (lines.length > 0) {
      const maxChars = Math.max(...lines.map((line) => line.text.length));
      const cardAspect = Math.max(2.5, (maxChars * 0.56) / lines.length);
      const anchor = resolveAnnotationAnchor(
        fromEntity.position,
        toEntity.position,
        adjustedRadius,
        settings.annotation.lineHeight,
        lines.length,
        cardAspect,
        settings.annotation.networkCenter,
      );
      group.add(createAccountAnnotation(lines, anchor, settings.annotation.lineHeight));
    }
  }

  parent.add(group);
  return group;
}

/**
 * Create bars for a single token (extracted from original createAccountBars logic)
 */
function createTokenBars(
  fromEntity: BarEndpoint,
  toEntity: BarEndpoint,
  normalizedDirection: THREE.Vector3,
  fromDerived: DerivedAccountData,
  toDerived: DerivedAccountData,
  _fromIsLeft: boolean,
  settings: AccountBarSettings,
  getEntitySize: (entityId: string, tokenId: number) => number,
  tokenId: number,
  tokenDecimals: number,
  barRadius: number,
): THREE.Group {
  const tokenGroup = new THREE.Group();
  const tokensToVisualUnits = 0.00001; // 1M tokens → 10 visual units
  const barScale = settings.capacityScale
    ? settings.capacityScale.get(tokenId) ?? 0
    : (tokensToVisualUnits / Math.pow(10, tokenDecimals)) * (settings.portfolioScale / 5000);

  // Canonical deriveDelta already nets drawn credit out of outOwnCredit / inPeerCredit,
  // preserving totalLength === totalCapacity * barScale so only |Δ| slides along a stationary bar.
  const fromSegments: AccountSegments = {
    inPeerCredit: fromDerived.inPeerCredit * barScale,
    inCollateral: fromDerived.inCollateral * barScale,
    inOwnCredit: fromDerived.inOwnCredit * barScale,
    outOwnCredit: fromDerived.outOwnCredit * barScale,
    outCollateral: fromDerived.outCollateral * barScale,
    outPeerCredit: fromDerived.outPeerCredit * barScale,
  };

  const toSegments: AccountSegments = {
    inPeerCredit: toDerived.inPeerCredit * barScale,
    inCollateral: toDerived.inCollateral * barScale,
    inOwnCredit: toDerived.inOwnCredit * barScale,
    outOwnCredit: toDerived.outOwnCredit * barScale,
    outCollateral: toDerived.outCollateral * barScale,
    outPeerCredit: toDerived.outPeerCredit * barScale,
  };

  // Get entity sizes to avoid collision
  const fromEntitySize = getEntitySize(fromEntity.id, tokenId);
  const toEntitySize = getEntitySize(toEntity.id, tokenId);

  if (settings.barsMode === 'spread') {
    renderSpreadMode(
      tokenGroup,
      fromEntity,
      toEntity,
      normalizedDirection,
      fromSegments,
      toSegments,
      fromEntitySize,
      toEntitySize,
      settings,
      barRadius  // Pass adjusted radius for this token count
    );
  } else {
    renderCloseMode(
      tokenGroup,
      fromEntity,
      toEntity,
      normalizedDirection,
      fromSegments,
      toSegments,
      settings,
      barRadius  // Pass adjusted radius for this token count
    );
  }

  return tokenGroup;
}

/**
 * Spread mode: each entity's bars extend FROM that entity toward the middle
 * Each entity shows their OWN perspective values on their side
 */
function renderSpreadMode(
  group: THREE.Group,
  fromEntity: BarEndpoint,
  toEntity: BarEndpoint,
  direction: THREE.Vector3,
  fromSegments: AccountSegments,
  toSegments: AccountSegments,
  fromEntitySize: number,
  toEntitySize: number,
  settings: AccountBarSettings,
  barRadius: number  // Adjusted radius passed from parent
): void {
  const safeGap = 0.2;

  // FROM entity bars - extend from fromEntity toward toEntity
  // Show FROM's perspective: their capacity + credit TO extended that FROM used
  const fromStartPos = fromEntity.position.clone().add(
    direction.clone().normalize().multiplyScalar(fromEntitySize + barRadius + safeGap)
  );

  let fromOffset = 0;
  // FROM's side of account: outOwnCredit → outCollateral → outPeerCredit
  // 1. outOwnCredit = credit FROM can use (extended by peer) - light red
  // 2. outCollateral = FROM's deposited collateral - green
  // 3. outPeerCredit = peer's debt using FROM's credit line - dark red (used credit)
  const fromBarSegments = [
    { length: fromSegments.outOwnCredit, colorType: 'availableCredit' as const, label: 'credit FROM can use' },
    { length: fromSegments.outCollateral, colorType: 'secured' as const, label: 'FROM deposited collateral' },
    { length: fromSegments.outPeerCredit, colorType: 'unsecured' as const, label: 'peer debt (using FROM credit)' }
  ];

  fromBarSegments.forEach((segment) => {
    if (segment.length > 0.01) {
      const bar = createBarCylinder(barRadius, segment.length, BAR_COLORS[segment.colorType], segment.colorType, 'left', settings.bilateralState);
      const barCenter = fromStartPos.clone().add(direction.clone().normalize().multiplyScalar(fromOffset + segment.length/2));
      bar.position.copy(barCenter);

      const axis = new THREE.Vector3(0, 1, 0);
      bar.quaternion.setFromUnitVectors(axis, direction.clone().normalize());

      group.add(bar);
    }
    fromOffset += segment.length;
  });

  // TO entity bars - extend from toEntity toward fromEntity
  // Show TO's perspective: their capacity + credit TO extended that FROM used
  const toStartPos = toEntity.position.clone().sub(
    direction.clone().normalize().multiplyScalar(toEntitySize + barRadius + safeGap)
  );

  let toOffset = 0;
  // TO's side of account: outOwnCredit → outCollateral → outPeerCredit
  // 1. outOwnCredit = credit TO can use (extended by peer) - light red
  // 2. outCollateral = TO's deposited collateral - green
  // 3. outPeerCredit = peer's debt using TO's credit line - dark red (used credit)
  const toBarSegments = [
    { length: toSegments.outOwnCredit, colorType: 'availableCredit' as const, label: 'credit TO can use' },
    { length: toSegments.outCollateral, colorType: 'secured' as const, label: 'TO deposited collateral' },
    { length: toSegments.outPeerCredit, colorType: 'unsecured' as const, label: 'peer debt (using TO credit)' }
  ];

  toBarSegments.forEach((segment) => {
    if (segment.length > 0.01) {
      const bar = createBarCylinder(barRadius, segment.length, BAR_COLORS[segment.colorType], segment.colorType, 'right', settings.bilateralState);
      // Position bars going toward fromEntity (subtract)
      const barCenter = toStartPos.clone().sub(direction.clone().normalize().multiplyScalar(toOffset + segment.length/2));
      bar.position.copy(barCenter);

      const axis = new THREE.Vector3(0, 1, 0);
      bar.quaternion.setFromUnitVectors(axis, direction.clone().normalize());

      group.add(bar);
    }
    toOffset += segment.length;
  });
}

/**
 * Close mode: stacked bars at centerline
 * FROM entity bars | DELTA SEPARATOR | TO entity bars
 */
function renderCloseMode(
  group: THREE.Group,
  fromEntity: BarEndpoint,
  toEntity: BarEndpoint,
  direction: THREE.Vector3,
  fromSegments: AccountSegments,
  toSegments: AccountSegments,
  settings: AccountBarSettings,
  barRadius: number  // Adjusted radius passed from parent
): void {

  // Same pattern as spread mode: outOwnCredit → outCollateral → outPeerCredit
  const fromBarSegments = [
    { length: fromSegments.outOwnCredit, colorType: 'availableCredit' as const },
    { length: fromSegments.outCollateral, colorType: 'secured' as const },
    { length: fromSegments.outPeerCredit, colorType: 'unsecured' as const }
  ];

  // Mirror around |Δ|: [from unused][from collateral][from debt] |Δ| [to debt][to collateral][to unused]
  const toBarSegments = [
    { length: toSegments.outPeerCredit, colorType: 'unsecured' as const },
    { length: toSegments.outCollateral, colorType: 'secured' as const },
    { length: toSegments.outOwnCredit, colorType: 'availableCredit' as const }
  ];

  // Calculate total length
  let fromLength = 0;
  let toLength = 0;
  fromBarSegments.forEach(seg => { fromLength += seg.length; });
  toBarSegments.forEach(seg => { toLength += seg.length; });

  const totalLength = fromLength + toLength;
  const centerPoint = fromEntity.position.clone().lerp(toEntity.position, 0.5);
  const startPos = centerPoint.clone().sub(direction.clone().normalize().multiplyScalar(totalLength / 2));

  let currentOffset = 0;

  // FROM entity bars (first half)
  fromBarSegments.forEach((segment) => {
    if (segment.length > 0.01) {
      const bar = createBarCylinder(barRadius, segment.length, BAR_COLORS[segment.colorType], segment.colorType, 'left', settings.bilateralState);
      const barCenter = startPos.clone().add(direction.clone().multiplyScalar(currentOffset + segment.length / 2));
      bar.position.copy(barCenter);
      bar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.clone().normalize());
      group.add(bar);
    }
    currentOffset += segment.length;
  });

  // Delta separator where the balance sits.
  const deltaOffset = currentOffset;
  if (totalLength > barRadius) {
    const separatorPos = startPos.clone().add(direction.clone().multiplyScalar(deltaOffset));
    const separator = createDeltaSeparator(barRadius, direction);
    separator.position.copy(separatorPos);
    group.add(separator);
  }

  // TO entity bars (second half)
  toBarSegments.forEach((segment) => {
    if (segment.length > 0.01) {
      const bar = createBarCylinder(barRadius, segment.length, BAR_COLORS[segment.colorType], segment.colorType, 'right', settings.bilateralState);
      const barCenter = startPos.clone().add(direction.clone().multiplyScalar(currentOffset + segment.length / 2));
      bar.position.copy(barCenter);
      bar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.clone().normalize());
      group.add(bar);
    }
    currentOffset += segment.length;
  });
}

function createBarCylinder(
  radius: number,
  length: number,
  color: number,
  colorType: keyof typeof BAR_COLORS,
  _barSide: 'left' | 'right',
  _bilateralState: AccountBarVisual | null | undefined,
): THREE.Mesh {
  const geometry = new THREE.CylinderGeometry(radius, radius, length, 32);
  const isUnusedCredit = colorType === 'availableCredit';
  const emissiveGain = isUnusedCredit ? 0.22 : colorType === 'unsecured' ? 0.42 : 0.36;
  const material = new THREE.MeshStandardMaterial({
    color,
    roughness: isUnusedCredit ? 0.36 : 0.22,
    metalness: isUnusedCredit ? 0.08 : 0.16,
    transparent: isUnusedCredit,
    opacity: isUnusedCredit ? 0.26 : 1.0,
    emissive: new THREE.Color(color).multiplyScalar(emissiveGain),
    depthWrite: !isUnusedCredit,
  });
  return new THREE.Mesh(geometry, material);
}

/** The delta marker: a razor-thin luminous wafer where net ownership cuts the capacity bar. */
function createDeltaSeparator(barRadius: number, direction: THREE.Vector3): THREE.Mesh {
  const diskRadius = barRadius * 1.65;
  const diskThickness = barRadius * 0.16;
  const geometry = new THREE.CylinderGeometry(diskRadius, diskRadius, diskThickness, 32);
  const material = new THREE.MeshLambertMaterial({
    color: DELTA_MARKER_COLOR,
    transparent: true,
    opacity: 0.98,
    emissive: DELTA_MARKER_COLOR,
    emissiveIntensity: 0.65,
  });
  const separator = new THREE.Mesh(geometry, material);
  separator.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.clone().normalize());
  return separator;
}

/**
 * Calculate perpendicular vector to entity connection line
 * Used for positioning parallel token bars
 */
function calculatePerpendicularVector(direction: THREE.Vector3): THREE.Vector3 {
  const up = new THREE.Vector3(0, 1, 0);
  let perpendicular = new THREE.Vector3().crossVectors(direction, up).normalize();

  // Edge case: If direction is vertical (parallel to UP), cross product fails
  if (perpendicular.length() < 0.01) {
    const forward = new THREE.Vector3(0, 0, 1);
    perpendicular = new THREE.Vector3().crossVectors(direction, forward).normalize();
  }

  return perpendicular;
}

/**
 * Translucent amber contest sleeve around an account frozen in an on-chain dispute.
 * Keeps the underlying green collateral and red credit cylinders legible inside it.
 */
function createDisputeIndicator(
  fromEntity: BarEndpoint,
  toEntity: BarEndpoint,
  barRadius: number,
): THREE.Group {
  const group = new THREE.Group();
  const midpoint = new THREE.Vector3().addVectors(fromEntity.position, toEntity.position).multiplyScalar(0.5);
  const direction = new THREE.Vector3().subVectors(toEntity.position, fromEntity.position);
  const sleeveLength = Math.max(2, direction.length() * 0.78);
  const sleeveRadius = barRadius * 1.88;
  const targetAxis = direction.clone().normalize();
  const sleeve = new THREE.Mesh(
    new THREE.CylinderGeometry(sleeveRadius, sleeveRadius, sleeveLength, 32, 1, true),
    new THREE.MeshBasicMaterial({
      color: DISPUTE_SLEEVE_COLOR,
      transparent: true,
      opacity: 0.19,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  sleeve.position.copy(midpoint);
  sleeve.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), targetAxis);
  sleeve.userData = { isDisputeGlow: true };
  group.add(sleeve);
  for (const sign of [-0.5, 0.5]) {
    const collar = new THREE.Mesh(
      new THREE.TorusGeometry(sleeveRadius, barRadius * 0.1, 12, 36),
      new THREE.MeshBasicMaterial({ color: DISPUTE_SLEEVE_COLOR, transparent: true, opacity: 0.88 }),
    );
    collar.position.copy(midpoint).add(targetAxis.clone().multiplyScalar(sign * sleeveLength));
    collar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), targetAxis);
    group.add(collar);
  }
  return group;
}
