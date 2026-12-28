/**
 * Recovery stays available during an entity switch. Lending can use token IDs without a catalog, because a loan
 * may be due while the network cannot be read. It waits for the first answer only: until then the names are coming.
 */
export function walletScreen(path: string, boardReady: boolean, pendingBoard: boolean, assets: 'reading' | 'unavailable' | 'ready') {
  if (path === '/jurisdictions' || path === '/settings' || path === '/sovereignty') return 'ready';
  if (!boardReady) return 'loading';
  if (pendingBoard) return path === '/ownership' || path === '/activity' ? 'ready' : 'quorum';
  return assets === 'ready' || (path === '/lend' && assets === 'unavailable') ? 'ready' : 'loading';
}

/** A local height says which state this device has. It cannot prove that it is the latest one. */
export function boardDeviceStatus(height: number | undefined, creator = false) {
  if (height === undefined || !Number.isSafeInteger(height) || height < 0) {
    return { title: 'Waiting for the local board record', note: 'Keep this wallet open.' };
  }
  if (height > 0) {
    return { title: 'This device has the full state', note: `Up to signed frame ${height}. Every new one arrives by itself while this wallet is open.` };
  }
  if (creator) {
    return {
      title: 'Waiting for quorum',
      note: 'The board starts once the required signers are online together. Keep this entity unfunded until then.',
    };
  }
  return {
    title: 'Waiting for the full state',
    note: 'Keep both wallets open: this device gets everything that the board has signed from another member. A board that has not signed yet starts once the required signers are online together.',
  };
}
