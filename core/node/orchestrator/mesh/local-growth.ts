import { join } from 'node:path';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../watchtower/standalone-server';
import type { ManagedPeerIdentity, MakerProfile } from '../market-maker/identity-resolver';

/** One local operator. Separate backup receipts and stores do not make this host resilient. */
export async function startLocalGrowth(dbRoot: string, hubs: ManagedPeerIdentity[], makers: MakerProfile[]) {
  const servers: StandaloneWatchtowerServer[] = [];
  const stop = async () => { await Promise.all(servers.map(tower => tower.close())); };
  try {
    const towers = ['WT1', 'WT2', 'WT3'].map(towerId => {
      const tower = startStandaloneWatchtowerServer({
        host: '127.0.0.1', port: 0, towerId, dbPath: join(dbRoot, 'towers', towerId),
      });
      servers.push(tower);
      return { towerId, url: `http://127.0.0.1:${tower.server.port}`, signerAddress: tower.store.signerAddress, mode: 'backup' };
    });
    return { info: { sharedOperator: true, hubs, makers, towers }, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
