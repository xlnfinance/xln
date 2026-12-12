import { commitEvmFeeAuthorization } from '../../../runtime/j-submit/evm/evm-fee-control';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { RuntimeInput, RuntimeReplica } from '../../../runtime/types';
import type {
  RuntimeAdapter,
  RuntimeAdapterAuthLevel,
	  RuntimeAdapterConfig,
	  RuntimeAdapterBrainVaultInput,
	  RuntimeAdapterBrainVaultOptions,
	  RuntimeAdapterBrainVaultRecovery,
	  RuntimeAdapterBrainVaultResult,
	  RuntimeAdapterControlAction,
	  RuntimeAdapterCrossJurisdictionIntentResult,
	  NumberedRegistrationCommand,
	  NumberedRegistrationCommandResult,
	  RuntimeAdapterReadQuery,
	  RuntimeAdapterSendOptions,
	  RuntimeAdapterSendResult,
	  RuntimeAdapterStatus,
	} from './types';
import { keccakTextHash } from '../../../protocol/crypto/keccak-text';
import { safeStringify } from '../../../protocol/serialization';
import { RuntimeAdapterError, requireRuntimeAdapterCommandReady } from './errors';
import { resolveRuntimeAdapterRead } from './resolve';
import type { RuntimeAdapterResolveContext } from './read/context';
import { getRuntimeCommandReadiness } from '../../../runtime/replica/lifecycle';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import type { RuntimePublishedNotice } from '../../../runtime/loop/loop-environment.ts';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import {
  ensurePendingNumberedRegistrationsResumed,
  registerNumberedEntities,
} from '../../../runtime/registration/numbered/numbered-registration-driver';

export type EmbeddedRuntimeAdapterDeps = {
  getEnv: () => RuntimeReplica | null;
  main?: (seed?: string | null) => Promise<RuntimeReplica>;
  enqueueRuntimeInput: (env: RuntimeReplica, input: RuntimeInput) => void;
  validateRuntimeInputAdmission: (env: RuntimeReplica, input: RuntimeInput) => void;
  submitCrossJurisdictionIntent: (
    env: RuntimeReplica,
    route: CrossJurisdictionSwapRoute,
  ) => Promise<RuntimeAdapterCrossJurisdictionIntentResult>;
  controlRuntime?: (env: RuntimeReplica, action: RuntimeAdapterControlAction) => Promise<unknown>;
  registerRuntimePublishedCallback: (
    env: RuntimeReplica,
    cb: (notice: RuntimePublishedNotice) => void,
  ) => (() => void);
  buildReadContext?: (env: RuntimeReplica) => Partial<Omit<RuntimeAdapterResolveContext, 'env'>>;
};

export class EmbeddedRuntimeAdapter implements RuntimeAdapter {
  readonly mode = 'embedded' as const;
  private env: RuntimeReplica | null = null;
  private unregister: (() => void) | null = null;
  private statusCbs = new Set<(status: RuntimeAdapterStatus) => void>();
  private changeCbs = new Set<(height: number) => void>();
  private currentStatus: RuntimeAdapterStatus = 'disconnected';
  private configuredRuntimeId = '';
  private publishedRuntimeId = '';
  private publishedHeight = 0;
  private publishedCommandReady = false;
  private publishedCommandReadyReason: string | null = 'adapter-disconnected';
  private seenCommands = new Map<string, { inputHash: string; result: RuntimeAdapterSendResult }>();

  constructor(private readonly deps: EmbeddedRuntimeAdapterDeps) {}

  get status(): RuntimeAdapterStatus {
    return this.currentStatus;
  }

  get runtimeId(): string {
    return this.publishedRuntimeId || this.configuredRuntimeId || 'embedded';
  }

  get serverFingerprint(): null {
    return null;
  }

  get currentHeight(): number {
    return this.publishedHeight;
  }

  get nextCommandSequence(): null {
    return null;
  }

  get commandLaneKind(): 'owner' {
    return 'owner';
  }

  get authLevel(): RuntimeAdapterAuthLevel | null {
    return 'admin';
  }

  get commandReady(): boolean {
    const env = this.resolveEnv();
    return this.currentStatus === 'connected' && this.publishedCommandReady && Boolean(env && getRuntimeCommandReadiness(env).ready);
  }

  get commandReadyReason(): string | null {
    if (this.currentStatus !== 'connected') return `adapter-${this.currentStatus}`;
    return this.publishedCommandReadyReason;
  }

  async connect(config: RuntimeAdapterConfig): Promise<void> {
    if (config.mode !== 'embedded') throw new RuntimeAdapterError('E_BAD_QUERY', 'EmbeddedRuntimeAdapter requires mode=embedded');
    this.setStatus('connecting');
    this.configuredRuntimeId = String(config.runtimeId || '').trim().toLowerCase();
    const env = config.seed && this.deps.main
      ? await this.deps.main(config.seed)
      : this.deps.getEnv();
    if (!env) throw new RuntimeAdapterError('E_INTERNAL', 'embedded runtime env is not ready', true);
    this.env = env;
    // Runtime may already be constructing H+1 when the UI attaches. Wait for
    // the writer instead of leaking speculative State or making UI startup
    // depend on a lucky event-loop ordering.
    await withRuntimeCommittedRead(env, () => this.publishCommittedMetadata(env));
    this.unregister?.();
    this.unregister = this.deps.registerRuntimePublishedCallback(env, (notice) => {
      this.publishCommittedNotice(notice);
      for (const cb of this.changeCbs) cb(this.publishedHeight);
    });
    this.setStatus('connected');
  }

  disconnect(): void {
    this.unregister?.();
    this.unregister = null;
    this.env = null;
    this.publishedRuntimeId = '';
    this.publishedHeight = 0;
    this.publishedCommandReady = false;
    this.publishedCommandReadyReason = 'adapter-disconnected';
    this.seenCommands.clear();
    this.setStatus('disconnected');
  }

  ensureOwnerCommandLane(): Promise<void> {
    return Promise.resolve();
  }

  read<T = unknown>(path: string, query?: RuntimeAdapterReadQuery): Promise<T> {
    const env = this.resolveEnv();
    if (!env) return Promise.reject(new RuntimeAdapterError('E_INTERNAL', 'embedded runtime env is not ready', true));
    return resolveRuntimeAdapterRead<T>({ env, ...this.deps.buildReadContext?.(env) }, path, query);
  }

  async send(input: RuntimeInput, options?: RuntimeAdapterSendOptions): Promise<RuntimeAdapterSendResult> {
    const env = this.resolveEnv();
    if (!env) throw new RuntimeAdapterError('E_INTERNAL', 'embedded runtime env is not ready', true);
    requireRuntimeAdapterCommandReady(env, input);
    const rawCommandId = options?.commandId;
    if (rawCommandId !== undefined) {
      const commandId = String(rawCommandId || '').trim();
      if (!/^[A-Za-z0-9._:-]{16,128}$/.test(commandId)) {
        throw new RuntimeAdapterError('E_BAD_QUERY', 'embedded runtime send requires a valid commandId');
      }
      const inputHash = keccakTextHash(safeStringify(input));
      const existing = this.seenCommands.get(commandId);
      if (existing) {
        if (existing.inputHash !== inputHash) {
          throw new RuntimeAdapterError(
            'E_BAD_QUERY',
            'runtime adapter commandId was reused with a different payload',
          );
        }
        return { ...existing.result, status: 'observed' };
      }
      this.deps.validateRuntimeInputAdmission(env, input);
      this.deps.enqueueRuntimeInput(env, input);
      const result: RuntimeAdapterSendResult = {
        height: Math.max(0, Math.floor(Number(env.state.height ?? 0))),
        status: 'pending',
      };
      if (this.seenCommands.size >= 4096) {
        const oldest = this.seenCommands.keys().next().value;
        if (oldest !== undefined) this.seenCommands.delete(oldest);
      }
      this.seenCommands.set(commandId, { inputHash, result });
      return result;
    }
    this.deps.validateRuntimeInputAdmission(env, input);
    this.deps.enqueueRuntimeInput(env, input);
    return { height: Math.max(0, Math.floor(Number(env.state.height ?? 0))) };
  }

  async submitCrossJurisdictionIntent(
    route: CrossJurisdictionSwapRoute,
  ): Promise<RuntimeAdapterCrossJurisdictionIntentResult> {
    const env = this.resolveEnv();
    if (!env) throw new RuntimeAdapterError('E_INTERNAL', 'embedded runtime env is not ready', true);
    requireRuntimeAdapterCommandReady(env);
    return await this.deps.submitCrossJurisdictionIntent(env, route);
  }

  async registerNumberedEntities(
    input: NumberedRegistrationCommand,
  ): Promise<NumberedRegistrationCommandResult> {
    const env = this.resolveEnv();
    if (!env) throw new RuntimeAdapterError('E_INTERNAL', 'embedded runtime env is not ready', true);
    requireRuntimeAdapterCommandReady(env);
    await ensurePendingNumberedRegistrationsResumed(env);
    return registerNumberedEntities(env, input);
  }

  deriveBrainVault(
    _input: RuntimeAdapterBrainVaultInput,
    _options: RuntimeAdapterBrainVaultOptions = {},
  ): Promise<RuntimeAdapterBrainVaultResult> {
    return Promise.reject(new RuntimeAdapterError(
      'E_BAD_QUERY',
      'embedded BrainVault derivation belongs to the browser worker backend',
    ));
  }

  revealBrainVaultMnemonic(): Promise<RuntimeAdapterBrainVaultRecovery> {
    return Promise.reject(new RuntimeAdapterError(
      'E_BAD_QUERY',
      'embedded mnemonic export belongs to the browser vault',
    ));
  }

  async control<T = unknown>(action: RuntimeAdapterControlAction): Promise<T> {
    const env = this.resolveEnv();
    if (!env) return Promise.reject(new RuntimeAdapterError('E_INTERNAL', 'embedded runtime env is not ready', true));
    if (typeof action === 'object' && action.type === 'authorize-evm-fees') {
      requireRuntimeAdapterCommandReady(env);
      return commitEvmFeeAuthorization(env, action, this.deps.enqueueRuntimeInput) as Promise<T>;
    }
    if (!this.deps.controlRuntime) {
      return Promise.reject(new RuntimeAdapterError('E_INTERNAL', 'runtime admin control is unavailable'));
    }
    return this.deps.controlRuntime(env, action) as Promise<T>;
  }

  onChange(cb: (height: number) => void): () => void {
    this.changeCbs.add(cb);
    return () => this.changeCbs.delete(cb);
  }

  onStatus(cb: (status: RuntimeAdapterStatus) => void): () => void {
    this.statusCbs.add(cb);
    return () => this.statusCbs.delete(cb);
  }

  private setStatus(status: RuntimeAdapterStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    for (const cb of this.statusCbs) cb(status);
  }

  private resolveEnv(): RuntimeReplica | null {
    return this.deps.getEnv() ?? this.env;
  }

  /**
   * Copy only committed scalar metadata out of the live Runtime object.
   *
   * Runtime frame construction mutates its owned State in place for
   * performance. Holding the object here is necessary for ingress, but UI
   * status must be a value snapshot so an uncommitted H+1 cannot leak.
   */
  private publishCommittedMetadata(env: RuntimeReplica): void {
    if (ensureRuntimeInfrastructure(env).stateMutationInFlight) {
      throw new RuntimeAdapterError(
        'E_INTERNAL',
        'RUNTIME_COMMITTED_STATE_UNAVAILABLE_RELOAD_REQUIRED',
        true,
      );
    }
    const readiness = getRuntimeCommandReadiness(env);
    this.publishedRuntimeId = String(env.runtimeId || this.configuredRuntimeId || 'embedded')
      .trim()
      .toLowerCase();
    this.publishedHeight = Math.max(0, Math.floor(Number(env.state.height ?? 0)));
    this.publishedCommandReady = readiness.ready;
    this.publishedCommandReadyReason = readiness.reason;
  }

  private publishCommittedNotice(notice: RuntimePublishedNotice): void {
    this.publishedRuntimeId = notice.runtimeId || this.configuredRuntimeId || 'embedded';
    this.publishedHeight = notice.height;
    this.publishedCommandReady = notice.commandReady;
    this.publishedCommandReadyReason = notice.commandReadyReason;
  }

}
