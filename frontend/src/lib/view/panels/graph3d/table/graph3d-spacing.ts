/** Pushes banks apart until no two touch and every account has room for its money. */
import type { GraphEntityData } from '../graph3d-types';

const PASSES = 40;

/** Moves the later of two banks in the list, never a pinned one. Returns true when anything moved. */
export function keepBanksApart(banks: readonly GraphEntityData[], roomBetween: (first: string, second: string) => number): boolean {
  let moved = false;
  for (let pass = 0, settled = false; pass < PASSES && !settled; pass += 1) {
    settled = true;
    banks.forEach((first, index) => banks.slice(index + 1).forEach((second) => {
      const missing = roomBetween(first.id, second.id) - first.position.distanceTo(second.position);
      const [free, still] = second.isPinned ? [first, second] : [second, first];
      if (missing <= 0.01 || free.isPinned) return;
      const away = free.position.clone().sub(still.position);
      if (away.lengthSq() < 1e-6) away.set(1, 0, 0);
      free.position.addScaledVector(away.normalize(), missing);
      settled = false;
      moved = true;
    }));
  }
  return moved;
}
