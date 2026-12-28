import { describe, expect, test } from 'bun:test';

import { buildJAdapterConfigFromJurisdiction } from '../../../jurisdiction/adapter/kernel/jurisdiction';
import { BrowserVMEthersProvider } from '../../../jurisdiction/adapter/browservm/browservm-ethers-provider';
import { requireJurisdictionChainId } from '../../../jurisdiction/machine/jurisdiction-stack';
import type { JurisdictionConfig } from '../../../entity/types';
import { XLN_EXTENSION_ORIGIN, XLN_MOBILE_ORIGIN } from '../../../support/site-origin';
import { isRpcTransportUnavailable, RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import {
  catalogStatus, DEV_CHAIN_IDS, VALUELESS_CHAIN_IDS, XLNC_CHAIN_ID, XLNC_MAINNET_CHAIN_ID, isXlncKindChainId,
} from '../../../jurisdiction/adapter/chain-ids';
import {
  XLNC_OBSERVER_RPC, XLNC_PUBLIC_RPC, assertXlncObserverStatus, requireXlncRpc, stoppedXlncObserverStatus,
  xlncCatalogRpc, xlncRpcForPage,
} from '../../../jurisdiction/adapter/kernel/xlnc-rpc';
import { assertRpcChainIdRaw } from '../../../jurisdiction/adapter/rpc/rpc-network';

const jurisdiction = (chainId: number | undefined): JurisdictionConfig => ({
  name: 'Chain identity test',
  address: 'http://127.0.0.1:8545',
  chainId,
  depositoryAddress: `0x${'11'.repeat(20)}`,
  entityRegistryAddress: `0x${'22'.repeat(20)}`,
});

describe('jurisdiction chain identity', () => {
  test('the network identity is required for activation even when the status is omitted', () => {
    expect(catalogStatus(2050, undefined)).toBe('pending');
    expect(catalogStatus(2050, ' ACTIVE ')).toBe('active');
    expect(catalogStatus(1, undefined)).toBe('active');
    for (const invalid of [undefined, '2050', 0, -1, 1.5]) {
      expect(catalogStatus(invalid, undefined)).toBe('invalid');
      expect(catalogStatus(invalid, 'active')).toBe('invalid');
      expect(catalogStatus(invalid, 'disabled')).toBe('disabled');
    }
  });

  test('XLNC mainnet has its own chain identity and no test privileges', () => {
    expect(XLNC_MAINNET_CHAIN_ID).toBe(2050);
    expect(XLNC_CHAIN_ID).toBe(391337);
    expect(isXlncKindChainId(XLNC_MAINNET_CHAIN_ID)).toBe(true);
    expect(DEV_CHAIN_IDS.has(XLNC_MAINNET_CHAIN_ID)).toBe(false);
    expect(VALUELESS_CHAIN_IDS.has(XLNC_MAINNET_CHAIN_ID)).toBe(false);
    expect(VALUELESS_CHAIN_IDS.has(XLNC_CHAIN_ID)).toBe(true);
    expect(assertRpcChainIdRaw('0x802', XLNC_MAINNET_CHAIN_ID)).toBe(2050);
    expect(() => assertRpcChainIdRaw('0x' + XLNC_CHAIN_ID.toString(16), XLNC_MAINNET_CHAIN_ID)).toThrow('chainId mismatch');
    expect(() => assertRpcChainIdRaw('0x802', XLNC_CHAIN_ID)).toThrow('chainId mismatch');
  });

  test('a desktop observer outage preserves restore and only terminal statuses stop wallet retries', () => {
    expect(() => assertXlncObserverStatus('running')).not.toThrow();
    for (const status of ['unconfigured', 'invalid-directory', 'missing-runtime', 'failed', 'stopped', 'starting']) {
      let failure: unknown;
      try { assertXlncObserverStatus(status); } catch (error) { failure = error; }
      expect(isRpcTransportUnavailable(failure)).toBe(true);
      expect(stoppedXlncObserverStatus(failure)).toBe(status === 'starting' ? undefined : status);
    }
    for (const message of ['XLNC_OBSERVER_STATUS_UNAVAILABLE', 'XLNC_DAILY_FUTURE', 'XLNC_DAILY_STALE']) {
      expect(stoppedXlncObserverStatus(new RpcTransportUnavailableError(message))).toBeUndefined();
    }
    expect(stoppedXlncObserverStatus(new Error('XLNC_OBSERVER_UNAVAILABLE:failed'))).toBeUndefined();
  });

  test('only the published web origin and extension use the public XLNC endpoint', () => {
    const site = 'https://xln.finance';
    const web = { origin: site, site, extension: false, desktop: false, native: false };
    const extension = { ...web, origin: XLN_EXTENSION_ORIGIN, extension: true };
    expect(xlncRpcForPage(web)).toBe('https://xln.finance/rpc3');
    expect(xlncRpcForPage(extension)).toBe(XLNC_PUBLIC_RPC);
    expect(xlncRpcForPage({ ...web, origin: 'https://other.example' })).toBeUndefined();
    expect(xlncRpcForPage({ ...extension, site: 'https://other.example' })).toBeUndefined();
    expect(xlncRpcForPage({ ...extension, extension: false })).toBeUndefined();
    expect(xlncRpcForPage({ ...web, extension: true })).toBeUndefined();
    for (const page of [null, { ...web, desktop: true }, { ...web, native: true }, { ...web, origin: XLN_MOBILE_ORIGIN }]) {
      expect(xlncRpcForPage(page)).toBe('http://127.0.0.1:19455');
      expect(xlncCatalogRpc('/rpc3', xlncRpcForPage(page))).toBe(XLNC_OBSERVER_RPC);
    }
    for (const endpoint of [XLNC_PUBLIC_RPC, XLNC_OBSERVER_RPC] as const) {
      expect(requireXlncRpc(endpoint, endpoint)).toBe(endpoint);
      expect(requireXlncRpc(endpoint + '/', endpoint)).toBe(endpoint);
      for (const suffix of ['//', '?query', '#fragment', '/other']) {
        expect(() => requireXlncRpc(endpoint + suffix, endpoint)).toThrow('XLNC_RPC_PROFILE_MISMATCH');
      }
    }
    expect(() => requireXlncRpc(XLNC_PUBLIC_RPC, XLNC_OBSERVER_RPC)).toThrow('XLNC_RPC_PROFILE_MISMATCH');
    expect(() => requireXlncRpc(XLNC_OBSERVER_RPC, XLNC_PUBLIC_RPC)).toThrow('XLNC_RPC_PROFILE_MISMATCH');
    expect(() => requireXlncRpc('http://127.0.0.1:19451', XLNC_OBSERVER_RPC)).toThrow('XLNC_RPC_PROFILE_MISMATCH');
  });

  test('accepts only exact positive safe integers', () => {
    expect(requireJurisdictionChainId(31337)).toBe(31337);
    expect(() => requireJurisdictionChainId(undefined)).toThrow(
      'JURISDICTION_CHAIN_ID_INVALID:undefined',
    );
    expect(() => requireJurisdictionChainId(1.5)).toThrow(
      'JURISDICTION_CHAIN_ID_INVALID:1.5',
    );
  });

  test('never attaches a malformed jurisdiction to the Anvil chain by default', () => {
    expect(() => buildJAdapterConfigFromJurisdiction(jurisdiction(undefined))).toThrow(
      'J_ADAPTER_JURISDICTION_CHAIN_ID_INVALID:undefined',
    );
    expect(buildJAdapterConfigFromJurisdiction(jurisdiction(31337)).chainId).toBe(31337);
  });

  test('never invents an Anvil identity for a malformed BrowserVM provider', () => {
    expect(() => new BrowserVMEthersProvider({})).toThrow(
      'BROWSERVM_ETHERS_CHAIN_ID_UNAVAILABLE',
    );
    expect(() => new BrowserVMEthersProvider({ getChainId: () => 1.5 })).toThrow(
      'BROWSERVM_ETHERS_CHAIN_ID_INVALID:1.5',
    );
  });
});
