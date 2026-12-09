import { isLoopbackCustodyPeer } from './session-admission';

type CustodyMutationRejection = {
  status: 403 | 415;
  code: 'CUSTODY_ORIGIN_FORBIDDEN' | 'CUSTODY_FETCH_SITE_FORBIDDEN' | 'CUSTODY_JSON_REQUIRED';
};

const externalRequestOrigin = (request: Request, directAddress: string): string | null => {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin === 'null' || !url.host) {
    return null;
  }
  const rawForwardedProto = isLoopbackCustodyPeer(directAddress)
    ? request.headers.get('x-forwarded-proto')?.split(',', 1)[0]?.trim().toLowerCase()
    : undefined;
  return rawForwardedProto === 'http' || rawForwardedProto === 'https'
    ? `${rawForwardedProto}://${url.host}`
    : url.origin;
};

export const rejectUnsafeCustodyMutation = (
  request: Request,
  directAddress = '',
): CustodyMutationRejection | null => {
  const expectedOrigin = externalRequestOrigin(request, directAddress);
  const actualOrigin = request.headers.get('origin')?.trim();
  if (!expectedOrigin || !actualOrigin || actualOrigin === 'null' || actualOrigin !== expectedOrigin) {
    return { status: 403, code: 'CUSTODY_ORIGIN_FORBIDDEN' };
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite.trim().toLowerCase() !== 'same-origin') {
    return { status: 403, code: 'CUSTODY_FETCH_SITE_FORBIDDEN' };
  }
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return { status: 415, code: 'CUSTODY_JSON_REQUIRED' };
  }
  return null;
};
