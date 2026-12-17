/** A failed connection confers no profile authority; callers must reject without storing. */
export class ProfileAuthorityUnavailableError extends Error {
  constructor(authorityUrl: string, code: 'ECONNREFUSED' | 'ECONNRESET', cause: Error) {
    super(`PROFILE_AUTHORITY_UNAVAILABLE:${code}:${authorityUrl}`, { cause });
    this.name = 'ProfileAuthorityUnavailableError';
  }
}

/** A server response is final for this announcement. Do not log the control service's response body. */
export class ProfileAuthorityHttpError extends Error {
  constructor(status: number) {
    super(`PROFILE_AUTHORITY_HTTP:${status}`);
    this.name = 'ProfileAuthorityHttpError';
  }
}
