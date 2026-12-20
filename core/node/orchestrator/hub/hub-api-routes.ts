import { safeStringify } from '../../../protocol/serialization';
import type { HubChild } from '../orchestrator-types';
import { fetchTextWithTimeout, hubResponseHeaders, readHubApiProxyTimeoutMs } from '../proxy';

type HubApiRouteDependencies = {
  host: string;
  getHubChildByEntityId: (entityId: string) => Pick<HubChild, 'apiPort'> | null;
  pollAllHubHealth: () => Promise<void>;
  proxyHubApi: (
    request: Request,
    pathname: '/api/faucet/offchain',
  ) => Promise<Response>;
};

export const createHubApiRoutes = (
  dependencies: HubApiRouteDependencies,
): {
  handleHubApiRequest: (
    request: Request,
    url: URL,
  ) => Promise<Response | null>;
  handleHubAccountRequest: (
    request: Request,
    url: URL,
    headers: Record<string, string>,
    operatorAuthorized: boolean,
  ) => Promise<Response | null>;
} => {
  const findHub = async (entityId: string): Promise<Pick<HubChild, 'apiPort'> | null> => {
    const cached = dependencies.getHubChildByEntityId(entityId);
    if (cached) return cached;
    await dependencies.pollAllHubHealth();
    return dependencies.getHubChildByEntityId(entityId);
  };

  const handleHubApiRequest = async (
    request: Request,
    url: URL,
  ): Promise<Response | null> => {
    return url.pathname === '/api/faucet/offchain' &&
      request.method === 'POST'
      ? dependencies.proxyHubApi(request, '/api/faucet/offchain')
      : null;
  };

  const handleHubAccountRequest = async (
    request: Request,
    url: URL,
    headers: Record<string, string>,
    operatorAuthorized: boolean,
  ): Promise<Response | null> => {
    if (
      url.pathname !== '/api/hub/account-status' ||
      request.method !== 'GET'
    ) {
      return null;
    }
    if (!operatorAuthorized) {
      return new Response(safeStringify({ error: 'Operator access required' }), { status: 403, headers });
    }
    const hubEntityId = String(
      url.searchParams.get('hubEntityId') || '',
    ).toLowerCase();
    const counterpartyEntityId = String(
      url.searchParams.get('counterpartyEntityId') || '',
    ).toLowerCase();
    const child = await findHub(hubEntityId);
    if (!child) {
      return new Response(
        safeStringify({
          success: false,
          code: 'HUB_ACCOUNT_STATUS_HUB_NOT_FOUND',
          error: `Hub not found for hubEntityId=${hubEntityId || 'missing'}`,
        }),
        { status: 404, headers },
      );
    }
    const childUrl = new URL(
      `http://${dependencies.host}:${child.apiPort}/api/account/status`,
    );
    childUrl.searchParams.set('hubEntityId', hubEntityId);
    childUrl.searchParams.set(
      'counterpartyEntityId',
      counterpartyEntityId,
    );
    const tokenIds = String(url.searchParams.get('tokenIds') || '').trim();
    if (tokenIds) childUrl.searchParams.set('tokenIds', tokenIds);
    try {
      const { response, text } = await fetchTextWithTimeout(
        childUrl.toString(),
        // Private operator read on a managed child. Never relay the caller's headers or credentials.
        { method: 'GET', redirect: 'error' },
        readHubApiProxyTimeoutMs('/api/account/status'),
      );
      return new Response(text, {
        status: response.status,
        headers: {
          ...headers,
          ...hubResponseHeaders(response),
        },
      });
    } catch (error) {
      return new Response(
        safeStringify({
          success: false,
          code: 'HUB_ACCOUNT_STATUS_PROXY_FAILED',
          error: error instanceof Error ? error.message : String(error),
        }),
        { status: 502, headers },
      );
    }
  };

  return { handleHubApiRequest, handleHubAccountRequest };
};
