type CustodyMutationRejection = {
  status: 403 | 415;
  code: 'CUSTODY_ORIGIN_FORBIDDEN' | 'CUSTODY_FETCH_SITE_FORBIDDEN' | 'CUSTODY_JSON_REQUIRED';
};

/** `origin` is the configured public origin. Nothing in the request, forwarded headers included, can change it. */
export const rejectUnsafeCustodyMutation = (request: Request, origin: string): CustodyMutationRejection | null => {
  if (request.headers.get('origin') !== origin) {
    return { status: 403, code: 'CUSTODY_ORIGIN_FORBIDDEN' };
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') {
    return { status: 403, code: 'CUSTODY_FETCH_SITE_FORBIDDEN' };
  }
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return { status: 415, code: 'CUSTODY_JSON_REQUIRED' };
  }
  return null;
};
