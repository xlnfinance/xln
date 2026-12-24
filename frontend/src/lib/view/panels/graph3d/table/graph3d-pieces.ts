/**
 * The pieces standing on the table. The stage states what should be there; this keeps every
 * piece whose picture did not change, draws the others again and frees what is gone.
 */
import type * as THREE from 'three';
import { detachGraphObject3D } from '../graph3d-renderer';

export type Piece = {
  id: string;
  /** Two pieces with the same id and picture look the same. */
  picture: string;
  draw: () => THREE.Object3D;
};

export class PieceTable {
  private readonly shown = new Map<string, { picture: string; object: THREE.Object3D }>();

  constructor(private readonly parent: THREE.Object3D) {}

  /** How many pieces the last call changed. */
  changed = 0;

  /** Shows exactly these pieces. True when anything on the table changed. */
  show(pieces: readonly Piece[]): boolean {
    const wanted = new Set(pieces.map((piece) => piece.id));
    this.changed = 0;
    for (const [id, { object }] of this.shown) {
      if (wanted.has(id)) continue;
      this.shown.delete(id);
      detachGraphObject3D(this.parent, object);
      this.changed += 1;
    }
    for (const { id, picture, draw } of pieces) {
      const known = this.shown.get(id);
      if (known?.picture === picture) continue;
      if (known) detachGraphObject3D(this.parent, known.object);
      const object = draw();
      object.userData['pieceId'] = id;
      this.parent.add(object);
      object.updateWorldMatrix(true, true); // The pointer may ask for it before the next frame.
      this.shown.set(id, { picture, object });
      this.changed += 1;
    }
    return this.changed > 0;
  }

  /** Pieces whose id starts with `kind:`. */
  objects(kind: string): THREE.Object3D[] {
    return [...this.shown].filter(([id]) => id.startsWith(`${kind}:`)).map(([, piece]) => piece.object);
  }
}

/** The id of the piece that `object` is a part of, without its kind. */
export function pieceIdOf(object: THREE.Object3D | null | undefined): string | null {
  for (let current = object ?? null; current; current = current.parent) {
    const id = current.userData['pieceId'] as string | undefined;
    if (id) return id.slice(id.indexOf(':') + 1);
  }
  return null;
}
