/** How many objects something still holds after a full collection. A `WeakRef` keeps its target until the turn ends. */
export const countAlive = async (refs: readonly WeakRef<object>[]): Promise<number> => {
  for (let round = 0; round < 3; round += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
    Bun.gc(true);
  }
  return refs.filter(ref => ref.deref() !== undefined).length;
};
