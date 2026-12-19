export type PerfAppSnapshot = { booting: boolean; chainSync: unknown; vaultCount: number };

let reader: (() => PerfAppSnapshot) | null = null;

export function registerPerfAppSnapshotReader(next: () => PerfAppSnapshot): void {
  reader = next;
}

export function readPerfAppSnapshot(): PerfAppSnapshot | null {
  return reader ? reader() : null;
}
