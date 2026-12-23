import { createServer } from 'node:net';

/** A loopback port that was free a moment ago. The caller binds it at once. */
export const reservePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(error => {
        if (error || !address || typeof address === 'string') reject(error ?? new Error('TEST_PORT_RESERVATION_FAILED'));
        else resolve(address.port);
      });
    });
  });
