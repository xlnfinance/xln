/** Recovery stays available during an entity switch. Lending can use token IDs without a catalog. */
export function walletScreen(path: string, boardReady: boolean, pendingBoard: boolean, assetsReady: boolean) {
  if (path === '/settings' || path === '/sovereignty') return 'ready';
  if (!boardReady) return 'loading';
  if (pendingBoard) return path === '/ownership' || path === '/activity' ? 'ready' : 'quorum';
  return assetsReady || path === '/lend' ? 'ready' : 'loading';
}

/** A local height says which board frame we have. It cannot prove we have the latest one. */
export function boardDeviceStatus(height: number | undefined, creator = false) {
  if (height === undefined || !Number.isSafeInteger(height) || height < 0) {
    return { title: 'Waiting for the local board record', note: 'Keep this wallet open.' };
  }
  if (height > 0) {
    return { title: `Local board height ${height}`, note: 'Compare this height with the organizer’s device.' };
  }
  if (creator) {
    return {
      title: 'Waiting for quorum',
      note: 'The board starts once the required signers are online together. Keep this entity unfunded until then.',
    };
  }
  return {
    title: 'Local board height 0',
    note: 'This device has no signed board frames yet. Keep both wallets open. If the board has already signed, ask the organizer to compare heights before funding it.',
  };
}
