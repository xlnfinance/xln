/** The recovery proxy accepts encrypted checkpoints, not ordinary command JSON.
 * Keep the ordinary API limit at 1 MiB; the larger transport ceiling only
 * applies to that allowlisted proxy, whose destination still enforces its quota.
 */
export const API_BODY_MAX_BYTES = 1024 * 1024;
export const WATCHTOWER_PROXY_BODY_MAX_BYTES = 8 * 1024 * 1024;

export const withApiBodyLimit = <Server>(
  handle: (request: Request, server: Server) => Response | undefined | Promise<Response | undefined>,
) => async (request: Request, server: Server): Promise<Response | undefined> =>
  await enforceApiBodyLimit(request) ?? await handle(request, server);

const parsePathname = (rawUrl: string): string => {
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return '';
  }
};

export async function enforceApiBodyLimit(request: Request): Promise<Response | null> {
  if (!request.body) return null;
  const limit = parsePathname(request.url) === '/api/watchtower-proxy'
    ? WATCHTOWER_PROXY_BODY_MAX_BYTES : API_BODY_MAX_BYTES;
  const tooLarge = (bytes: number) => Response.json({
    error: 'API_BODY_TOO_LARGE', bytes, maxBytes: limit,
  }, { status: 413 });
  const rawLength = request.headers.get('content-length');
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      return Response.json({ error: 'API_CONTENT_LENGTH_INVALID' }, { status: 400 });
    }
    const declaredBig = BigInt(trimmed);
    if (declaredBig > BigInt(limit)) {
      const reported = declaredBig <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(declaredBig)
        : Number.MAX_SAFE_INTEGER;
      return tooLarge(reported);
    }
  }
  // Retain the original Request identity: server.requestIP(request) is used by
  // operator authorization. Reconstructing it could lose the authenticated peer.
  const body = request.clone().body;
  if (!body) throw new Error('API_BODY_CLONE_MISSING');
  const reader = body.getReader();
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return null;
    if (!value) continue;
    size += value.byteLength;
    if (size > limit) {
      // A tee's cancellation waits for its other branch. Do not await it while
      // the untouched original request is deliberately not being dispatched.
      void reader.cancel().catch(error => console.error('API_BODY_CANCEL_FAILED', error));
      return tooLarge(size);
    }
  }
}
