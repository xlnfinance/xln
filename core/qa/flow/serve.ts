/**
 * The local QA server: hands out recorded runs and starts new ones.
 * Mounted only by `bun run qa` on 127.0.0.1. No deployed server imports this file.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { requireArray, requireBoolean, requireBoundaryRecord } from '../../protocol/boundary-validation';
import { safeStringify } from '../../protocol/serialization';
import { readHltProbeHistory } from '../hlt/probe-record';
import { FLOWS, WALLETS } from './catalog';
import { FlowControl, flowEvidenceRoot, type FlowOrder } from './control';
import { EVIDENCE_PATH } from './evidence';

const code = 'FLOW_ORDER_INVALID';
const MIME: Record<string, string> = { '.json': 'application/json', '.jpg': 'image/jpeg', '.webm': 'video/webm' };

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  let body = '';
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > 20_000) throw new Error(code);
  }
  return JSON.parse(body);
};

const decodeOrders = (value: unknown): FlowOrder[] => requireArray(value, code).map(entry => {
  const row = requireBoundaryRecord(entry, code);
  const flow = FLOWS.find(item => item.id === row['flow']);
  const wallet = WALLETS.find(item => item === row['wallet']);
  if (!flow || !wallet) throw new Error(code);
  return { flow: flow.id, wallet };
});

/** Answers true when the request was for the QA page. */
export const createQaServer = (repo: string, port: number, root = flowEvidenceRoot(repo)) => {
  const control = new FlowControl(repo, root);
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = req.url ?? '';
    if (!path.startsWith('/__qa/') && !path.startsWith('/qa-evidence/')) return false;
    const answer = (status: number, body: string | Buffer, headers: Record<string, string> = {}): true => {
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...headers }).end(body);
      return true;
    };
    // Another site open in the same browser must not read evidence or start tests.
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${port}`
      || req.headers['sec-fetch-site'] !== 'same-origin') return answer(403, '"QA_LOOPBACK_REQUIRED"');
    try {
      const evidence = path.startsWith('/qa-evidence/') ? path.slice('/qa-evidence/'.length) : '';
      if (req.method === 'GET' && EVIDENCE_PATH.test(evidence)) {
        const file = join(root, evidence);
        return existsSync(file) ? answer(200, readFileSync(file), { 'Content-Type': MIME[extname(file)] ?? '' }) : answer(404, '"NOT_FOUND"');
      }
      if (req.method === 'GET' && path === '/__qa/probes') {
        let skipped = 0;
        const records = readHltProbeHistory(repo, () => { skipped++; });
        return answer(200, safeStringify(records), { 'X-QA-Skipped': String(skipped) });
      }
      if (req.method === 'POST' && path === '/__qa/run') {
        const body = requireBoundaryRecord(await readBody(req), code);
        control.enqueue(decodeOrders(body['orders']), requireBoolean(body['watch'], code));
        return answer(202, '{}');
      }
      if (req.method === 'POST' && path === '/__qa/stop') {
        await control.stop();
        return answer(200, '{}');
      }
      return answer(404, '"NOT_FOUND"');
    } catch (error) {
      return answer(400, safeStringify(error instanceof Error ? error.message : String(error)));
    }
  };
};
