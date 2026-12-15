import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimLedger, clearSocket } from './process-lock';

test('a second service cannot open the same ledger, and a killed one leaves nothing behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'custody-lock-'));
  const path = join(dir, 'custody.sqlite');
  const socket = join(dir, 'gateway.sock');
  try {
    const source = `
      const { claimLedger } = await import(${JSON.stringify(join(import.meta.dir, 'process-lock.ts'))});
      globalThis.lock = claimLedger(${JSON.stringify(path)});
      Bun.serve({ unix: ${JSON.stringify(socket)}, fetch: () => new Response('') });
      console.log('ready');
      setInterval(() => {}, 1000);`;
    const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'inherit' });
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain('ready');
    expect(() => claimLedger(path)).toThrow('LEDGER_ALREADY_SERVED');
    child.kill('SIGKILL');
    await child.exited;
    const lock = claimLedger(path);
    expect(() => claimLedger(path)).toThrow('LEDGER_ALREADY_SERVED');
    clearSocket(socket);
    const server = Bun.serve({ unix: socket, fetch: () => new Response('') });
    await server.stop(true);
    lock.close();
    claimLedger(path).close();
    writeFileSync(join(dir, 'file'), 'not a socket');
    expect(() => clearSocket(join(dir, 'file'))).toThrow('SOCKET_PATH_OCCUPIED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
