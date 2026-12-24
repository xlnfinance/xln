import { XLN_EXTENSION_ORIGIN } from '../../../support/site-origin';
import { canonicalizeRuntimeWsAudience } from '../../network/p2p/ws-protocol';

const relayAudienceFromWebOrigin = (origin: string): string | null => {
  try {
    const parsed = new URL(origin);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.pathname !== '/' || parsed.search || parsed.hash ||
      parsed.username || parsed.password) return null;
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    parsed.pathname = '/relay';
    return canonicalizeRuntimeWsAudience(parsed.toString());
  } catch {
    return null;
  }
};

export const relayAudienceFromWebUrl = (webUrl: string): string => {
  const parsed = new URL('/relay', webUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return canonicalizeRuntimeWsAudience(parsed.toString());
};

export const resolveConfiguredRelayAudience = (input: {
  requestUrl: string;
  origin: string | null;
  /** Only populated by the caller after verifying a trusted loopback TLS proxy socket. */
  forwardedProto?: string | null;
  configuredAudiences: ReadonlySet<string>;
}): string | null => {
  // A browser's Origin retains the public TLS scheme after a loopback proxy
  // terminates TLS. It is never authority by itself: only an exact
  // operator-configured audience can be selected.
  // Our Chrome extension is served by no site, so like a program it is told by the address that it asked for.
  if (input.origin && input.origin !== XLN_EXTENSION_ORIGIN) {
    const originAudience = relayAudienceFromWebOrigin(input.origin);
    return originAudience && input.configuredAudiences.has(originAudience)
      ? originAudience
      : null;
  }
  const directAudience = canonicalizeRuntimeWsAudience(input.requestUrl);
  // Non-browser clients (CLI daemons, OTC bots, sovereign runtimes) send no
  // Origin header. When a verified loopback reverse proxy terminates TLS and
  // sets X-Forwarded-Proto: https, match the exact configured wss:// audience.
  if (input.forwardedProto?.toLowerCase() === 'https' && directAudience.startsWith('ws://')) {
    const tlsAudience = `wss://${directAudience.slice('ws://'.length)}`;
    if (input.configuredAudiences.has(tlsAudience)) return tlsAudience;
  }
  return input.configuredAudiences.has(directAudience) ? directAudience : null;
};
