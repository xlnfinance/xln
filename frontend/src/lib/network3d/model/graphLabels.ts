/**
 * Words on the model. Every label goes through this one layer: constant size on screen,
 * one canvas pixel per device pixel, always in front, and moved aside when two would touch.
 */
import * as THREE from 'three';
import { cssColor, GRAPH_PALETTE } from './graphPalette';

const TONES = { ink: 'ink', quiet: 'quiet', secured: 'securedText', debt: 'debtText', onInk: 'paper' } as const;
const toneColor = (tone: keyof typeof TONES): string => cssColor(GRAPH_PALETTE[TONES[tone]]);

export type LabelLine = { text: string; tone: keyof typeof TONES; strong?: boolean };

export type GraphLabel = {
  id: string;
  lines: LabelLine[];
  /** The point of the model the words are about. */
  anchor: THREE.Vector3;
  /** Model units around the anchor that the words keep clear of. */
  clear: number;
  /** Before the piece or behind it, as the viewer sees it. */
  place: 'front' | 'back';
  /** The other side of the piece is free paper too, for words that find no room on this one. */
  bothSides?: boolean;
  /** On the piece itself, when the words fit there; `only`: nowhere else. */
  on?: boolean | 'only';
  /** Direction of the piece on the table: its words stand beside it, never along it. */
  along: THREE.Vector3;
  /** Lower ranks are placed first; a label that finds no room is left out. */
  rank: number;
  /** The solid the words belong to; they keep off every other one. */
  solid?: string;
  /** Better no words than words beside another piece: so many pixels along their own, and out from it, these go at most. */
  tied?: { along: number; out: number };
  /** Shown only when the label with this id, of a lower rank, found no room. */
  insteadOf?: string;
};

/** A label with the size of its words in CSS pixels. */
export type SizedLabel = { label: GraphLabel; width: number; height: number };

/** Corners of a piece that no foreign label may cover; a `pale` one is covered before a label is left out. */
export type GraphSolid = { id: string; corners: readonly THREE.Vector3[]; pale?: boolean };

/** Font sizes in CSS pixels. */
export type LabelType = { strong: number; plain: number };

/** The part of the canvas that no caption or panel covers, in CSS pixels. */
export type StageWindow = { left: number; top: number; right: number; bottom: number };

export type LabelView = {
  camera: THREE.PerspectiveCamera;
  width: number;
  height: number;
  pixelRatio: number;
  window: StageWindow;
  /** Beside an upright piece, words stand on this side of it: -1 left, 1 right. */
  beside: -1 | 1;
  solids: readonly GraphSolid[];
  /** While the camera flies only names stay; amounts would hop from place to place. */
  flying: boolean;
};

type Rect = { left: number; top: number; right: number; bottom: number };
type Entry = SizedLabel & { words: string; sprite: THREE.Sprite; rect: Rect | null; crowdedOut: boolean; sinceMs: number };

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const HALO = 3;
const GAP = 5;
const APPEAR_MS = 200;

/** Displacements to try, nearest first: `along` the piece, then further `out` from it. All lie between the two farthest. */
const FARTHEST = [{ along: -160, out: 0 }, { along: 160, out: 100 }] as const;
const DISPLACEMENTS = Array.from({ length: 26 }, (_, index) => index * 4).flatMap((out) => (
  Array.from({ length: 41 }, (_, index) => index * 8 - 160).map((along) => ({ along, out }))
)).sort((a, b) => Math.abs(a.along) + a.out * 2 - Math.abs(b.along) - b.out * 2);

/** So far along its piece a label still stands beside its own part of it. */
const NEAR = 48;

const overlaps = (a: Rect, b: Rect, margin: number): boolean => (
  a.left < b.right + margin && b.left < a.right + margin && a.top < b.bottom + margin && b.top < a.bottom + margin
);

const around = (a: Rect, b: Rect): Rect => ({
  left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
});

const inside = (a: Rect, frame: Rect): boolean => (
  a.left >= frame.left && a.right <= frame.right && a.top >= frame.top && a.bottom <= frame.bottom
);

const fontOf = (line: LabelLine, type: LabelType): string => (line.strong ? `600 ${type.strong}px ${FONT}` : `450 ${type.plain}px ${FONT}`);
const lineHeight = (line: LabelLine, type: LabelType): number => Math.round((line.strong ? type.strong : type.plain) * 1.22);

/**
 * The place of every label for this camera, as near to its piece as the others leave room.
 * A label whose piece is out of the picture has none, and one that found no room is `crowdedOut`.
 */
export function placeLabels(labels: readonly SizedLabel[], view: LabelView, crowdedOut = new Set<string>()): Map<string, { rect: Rect; at: { x: number; y: number } }> {
  const focal = view.camera.projectionMatrix.elements[5]!;
  const toPixels = (anchor: THREE.Vector3): { x: number; y: number; perUnit: number } => {
    const seen = anchor.clone().applyMatrix4(view.camera.matrixWorldInverse);
    const perUnit = (view.height / 2) * (focal / Math.max(1e-6, -seen.z));
    const clip = seen.applyMatrix4(view.camera.projectionMatrix);
    return { x: ((clip.x + 1) / 2) * view.width, y: ((1 - clip.y) / 2) * view.height, perUnit };
  };
  const solids = view.solids.map(({ id, corners, pale = false }) => {
    const seen = corners.map(toPixels);
    const [xs, ys] = [seen.map(({ x }) => x), seen.map(({ y }) => y)];
    return { id, pale, rect: { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) } };
  });
  const snap = (value: number): number => Math.round(value * view.pixelRatio) / view.pixelRatio;
  const placed = new Map<string, { rect: Rect; at: { x: number; y: number } }>();
  for (const { label, width, height } of [...labels].sort((a, b) => a.label.rank - b.label.rank)) {
    const at = toPixels(label.anchor);
    if (!inside({ left: at.x, right: at.x, top: at.y, bottom: at.y }, view.window)) continue;
    if ((view.flying && label.rank > 0) || (label.insteadOf && placed.has(label.insteadOf))) continue;
    const reach = label.clear * at.perUnit;
    const onPiece = Boolean(label.on) && width <= reach * 1.9;
    if (label.on === 'only' && !onPiece) continue;
    const tip = toPixels(label.anchor.clone().add(label.along));
    const lengthwise = Math.abs(tip.x - at.x) >= Math.abs(tip.y - at.y);
    const rectFor = (away: -1 | 1) => ({ along, out }: { along: number; out: number }): Rect => {
      const distance = reach + GAP + out;
      const x = lengthwise ? at.x + along : at.x + (onPiece ? 0 : view.beside * away * (distance + width / 2));
      const y = lengthwise ? at.y + (onPiece ? 0 : away * (distance + height / 2)) : at.y + along;
      const left = snap(x - width / 2);
      const top = snap(y - height / 2);
      return { left, top, right: left + width, bottom: top + height };
    };
    const side = label.place === 'back' ? -1 : 1;
    const other = side === 1 ? -1 : 1;
    const sides: Array<-1 | 1> = label.bothSides ? [side, other] : [side];
    const reachable = sides.flatMap((away) => FARTHEST.map(rectFor(away))).reduce(around);
    // A piece that the edge of the picture cuts through its name goes without one.
    if (onPiece && !inside(rectFor(side)({ along: 0, out: 0 }), view.window)) continue;
    // Words on their own piece only keep off other words. Beside it they may touch it, but not wander over it.
    const foreign = [...[...placed.values()].map(({ rect }) => ({ rect, pale: false })), ...(onPiece ? [] : solids.filter(({ id }) => id !== label.solid))]
      .filter(({ rect }) => overlaps(reachable, rect, 2));
    const own = solids.filter(({ id }) => id === label.solid);
    const freeOf = (blockers: ReadonlyArray<{ rect: Rect }>): Rect | undefined => {
      for (const away of sides) {
        for (const shift of onPiece ? [{ along: 0, out: 0 }] : DISPLACEMENTS) {
          if (label.tied && (Math.abs(shift.along) > label.tied.along || shift.out > label.tied.out)) continue;
          const candidate = rectFor(away)(shift);
          const wandered = !onPiece && (away !== side || Math.abs(shift.along) > NEAR);
          if (inside(candidate, view.window) && ![...blockers, ...(wandered ? own : [])].some(({ rect }) => overlaps(candidate, rect, 2))) return candidate;
        }
      }
      return undefined;
    };
    const rect = freeOf(foreign) ?? freeOf(foreign.filter(({ pale }) => !pale));
    if (rect) placed.set(label.id, { rect, at });
    else crowdedOut.add(label.id);
  }
  return placed;
}

/** Without a flat screen to lay words out on, a label stands over its piece and over any label it would touch: how high above its anchor. */
export function standLabels(labels: readonly SizedLabel[], unitsPerPixel: number): Map<string, number> {
  const standing: Array<{ at: THREE.Vector3; half: number; foot: number; top: number }> = [];
  return new Map(labels.map(({ label, width, height }) => {
    const [at, half, tall] = [label.anchor, (width * unitsPerPixel) / 2, height * unitsPerPixel];
    let foot = label.clear;
    for (const other of [...standing].sort((a, b) => a.foot - b.foot)) {
      if (at.distanceTo(other.at) < half + other.half && foot < other.top && foot + tall > other.foot) foot = other.top;
    }
    standing.push({ at, half, foot, top: foot + tall });
    return [label.id, foot];
  }));
}

/** Centred lines; on the paper with a halo that keeps rails away. `width` and `height` are CSS pixels. */
export function wordsTexture(lines: readonly LabelLine[], type: LabelType, pixelRatio: number, onPaper = true): { texture: THREE.CanvasTexture; width: number; height: number } {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('GRAPH_LABEL_CONTEXT_UNAVAILABLE');
  const widths = lines.map((line) => {
    context.font = fontOf(line, type);
    return context.measureText(line.text).width;
  });
  const width = Math.ceil(Math.max(...widths)) + HALO * 2;
  const height = lines.reduce((sum, line) => sum + lineHeight(line, type), 0) + HALO * 2;
  canvas.width = Math.round(width * pixelRatio);
  canvas.height = Math.round(height * pixelRatio);
  context.scale(pixelRatio, pixelRatio);
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineJoin = 'round';
  context.lineWidth = HALO * 1.6;
  context.strokeStyle = cssColor(GRAPH_PALETTE.paper);
  let top = HALO;
  for (const line of lines) {
    const middle = top + lineHeight(line, type) / 2 + 0.5;
    context.font = fontOf(line, type);
    if (onPaper) context.strokeText(line.text, width / 2, middle);
    context.fillStyle = toneColor(line.tone);
    context.fillText(line.text, width / 2, middle);
    top += lineHeight(line, type);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  return { texture, width, height };
}

export class GraphLabelLayer {
  readonly group = new THREE.Group();
  private readonly entries = new Map<string, Entry>();

  constructor() {
    this.group.name = 'xln-graph-labels';
  }

  /** Shows exactly these labels. A label whose words did not change keeps its texture. */
  set(labels: readonly GraphLabel[], type: LabelType, pixelRatio: number): void {
    const wanted = new Set(labels.map((label) => label.id));
    for (const [id, entry] of this.entries) if (!wanted.has(id)) this.drop(id, entry);
    for (const label of labels) {
      const words = JSON.stringify([label.lines, type, pixelRatio, GRAPH_PALETTE.paper]);
      const known = this.entries.get(label.id);
      if (known?.words === words) {
        known.label = label;
        known.sprite.position.copy(label.anchor);
        continue;
      }
      if (known) this.drop(label.id, known);
      const { texture, width, height } = wordsTexture(label.lines, type, pixelRatio, !label.on);
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false }));
      sprite.renderOrder = 10;
      sprite.frustumCulled = false;
      sprite.raycast = () => {};
      sprite.position.copy(label.anchor);
      this.group.add(sprite);
      this.entries.set(label.id, { label, words, sprite, width, height, rect: known?.rect ?? null, crowdedOut: false, sinceMs: known?.sinceMs ?? 0 });
    }
  }

  /** Shows every label that has a place for this camera. True while one is still appearing. */
  place(view: LabelView, nowMs: number): boolean {
    const crowdedOut = new Set<string>();
    const places = placeLabels([...this.entries.values()], view, crowdedOut);
    const perPixel = 2 / (view.height * view.camera.projectionMatrix.elements[5]!);
    let appearing = false;
    for (const [id, entry] of this.entries) {
      const { sprite, width, height } = entry;
      const place = places.get(id);
      if (place && !entry.rect) entry.sinceMs = nowMs;
      entry.rect = place?.rect ?? null;
      entry.crowdedOut = crowdedOut.has(id) && ![...this.entries.values()].some(({ label }) => label.insteadOf === id && places.has(label.id));
      sprite.visible = Boolean(place);
      if (!place) continue;
      sprite.material.opacity = Math.min(1, Math.max(0, (nowMs - entry.sinceMs) / APPEAR_MS));
      appearing ||= sprite.material.opacity < 1;
      if (sprite.material.sizeAttenuation) {
        sprite.material.sizeAttenuation = false;
        sprite.material.needsUpdate = true;
      }
      sprite.scale.set(width * perPixel, height * perPixel, 1);
      sprite.center.set((place.at.x - place.rect.left) / width, (place.rect.bottom - place.at.y) / height);
    }
    return appearing;
  }

  /** The words as a headset shows them. */
  placeInRoom(unitsPerPixel: number): void {
    const feet = standLabels([...this.entries.values()], unitsPerPixel);
    for (const { label, sprite, width, height } of this.entries.values()) {
      if (!sprite.material.sizeAttenuation) {
        sprite.material.sizeAttenuation = true;
        sprite.material.needsUpdate = true;
      }
      sprite.visible = true;
      sprite.material.opacity = 1;
      sprite.scale.set(width * unitsPerPixel, height * unitsPerPixel, 1);
      sprite.center.set(0.5, -feet.get(label.id)! / (height * unitsPerPixel));
    }
  }

  /** What is written where, for observation and for measuring legibility. */
  snapshot(): Array<{ id: string; text: string; tones: string[]; rect: Rect | null; crowdedOut: boolean }> {
    return [...this.entries.values()].map(({ label, rect, crowdedOut }) => ({
      id: label.id, text: label.lines.map((line) => line.text).join(' '), tones: label.lines.map((line) => toneColor(line.tone)), rect, crowdedOut,
    }));
  }

  private drop(id: string, entry: Entry): void {
    this.group.remove(entry.sprite);
    entry.sprite.material.map?.dispose();
    entry.sprite.material.dispose();
    this.entries.delete(id);
  }
}
