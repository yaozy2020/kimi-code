import { StringDecoder } from 'node:string_decoder';

import { createDecorator, type LiveRef, ref, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import {
  IEnvironmentService,
  type EnvironmentResolver,
} from '#/app/environment/environment';
import { IFlagService } from '#/app/flag/flag';
import { IProjectService } from '#/app/project/project';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { Error2, ErrorCodes } from '#/errors';
import { mergeStdioEnv } from '#/mcpCore/client-stdio';
import { stableConfigJson } from '#/mcpCore/connection-manager';
import type { IHostProcess } from '#/os/interface/hostProcess';

type EnvironmentLease = Awaited<ReturnType<EnvironmentResolver['acquireWhenReady']>>;

import { UI_PLUGINS_FLAG_ID } from './flag';
import { IPluginService } from './plugin';
import { isPublicPluginBackendMethodName } from './pluginBackendRunner';
import { normalizePluginId, type PluginBackendRuntimeEntry } from './types';
import { IPluginUiGovernanceService } from './uiGovernance';
import {
  drainNewlineFrames,
  resolvePluginUiSessionContext,
  subscribePluginUiRuntimeInvalidation,
} from './uiSessionContext';

export const DEFAULT_PLUGIN_BACKEND_CALL_TIMEOUT_MS = 120_000;
const MAX_PLUGIN_BACKEND_CALL_TIMEOUT_MS = 600_000;
const BACKEND_STARTUP_TIMEOUT_MS = 30_000;
const BACKEND_SELF_EXIT_GRACE_MS = 250;
const BACKEND_KILL_GRACE_MS = 1_000;
const STDERR_TAIL_CAPACITY = 8_192;

export interface PluginBackendCallContext {
  readonly caller: 'ui';
  readonly pluginId: string;
  readonly pluginRoot: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly workspaceRoot?: string;
}

export interface CallPluginBackendOptions {
  readonly pluginId: string;
  readonly method: string;
  readonly args?: unknown;
  readonly hasArgs?: boolean;
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface IPluginBackendService {
  readonly _serviceBrand: undefined;
  call(input: CallPluginBackendOptions): Promise<unknown>;
  stopPlugin(pluginId: string): Promise<void>;
  stopAll(): Promise<void>;
}

export const IPluginBackendService: ServiceIdentifier<IPluginBackendService> =
  createDecorator<IPluginBackendService>('pluginBackendService');

interface PendingBackendCall {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface PooledBackendProcess {
  readonly pluginId: string;
  readonly signature: string;
  readonly lease: EnvironmentLease;
  readonly process: IHostProcess;
  readonly pending: Map<string, PendingBackendCall>;
  stderrTail: string;
  closed: boolean;
  stoppingPromise?: Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function computeBackendSignature(entry: PluginBackendRuntimeEntry): string {
  return stableConfigJson({
    command: entry.command,
    args: entry.args,
    cwd: entry.cwd,
    env: entry.env,
    resolvedEntry: entry.resolvedEntry,
  });
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error('Plugin backend call aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfSignalAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw createAbortError(signal.reason);
  }
}

function normalizeCallTimeoutMs(rawTimeoutMs: number | undefined): number {
  if (rawTimeoutMs === undefined || !Number.isFinite(rawTimeoutMs)) {
    return DEFAULT_PLUGIN_BACKEND_CALL_TIMEOUT_MS;
  }
  const rounded = Math.floor(rawTimeoutMs);
  if (rounded <= 0) return DEFAULT_PLUGIN_BACKEND_CALL_TIMEOUT_MS;
  return Math.min(rounded, MAX_PLUGIN_BACKEND_CALL_TIMEOUT_MS);
}

export class PluginBackendService extends Service implements IPluginBackendService {
  declare readonly _serviceBrand: undefined;

  private readonly processes = new Map<string, PooledBackendProcess>();
  private readonly pluginQueues = new Map<string, Promise<void>>();
  private nextRequestSeq = 0;
  private disposed = false;
  private shutdownPromise?: Promise<void>;

  constructor(
    @IEnvironmentService private readonly environmentResolver: EnvironmentResolver,
    @IPluginService private readonly plugins: IPluginService,
    @ref(IProjectService) private readonly projectServiceRef?: LiveRef<IProjectService>,
    @ref(ISessionManager) private readonly sessionManagerRef?: LiveRef<ISessionManager>,
    @ref(ISessionIndex) private readonly sessionIndexRef?: LiveRef<ISessionIndex>,
    @ref(IFlagService) private readonly flagsRef?: LiveRef<IFlagService>,
    @ref(IPluginUiGovernanceService) uiGovernanceRef?: LiveRef<IPluginUiGovernanceService>,
  ) {
    super();
    this.unitBook.register(() => this.shutdownAll(), 'plugin-backend-shutdown');
    subscribePluginUiRuntimeInvalidation(
      (d) => this._register(d),
      { plugins: this.plugins, uiGovernanceRef, flagsRef },
      (id) => void this.stopPlugin(id),
      () => this.stopAll(),
    );
  }

  async call(input: CallPluginBackendOptions): Promise<unknown> {
    if (this.disposed) {
      throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Server is shutting down');
    }
    throwIfSignalAborted(input.signal);

    const flags = this.flagsRef?.current;
    if (flags !== undefined && !flags.enabled(UI_PLUGINS_FLAG_ID)) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        'UI plugins experimental flag "ui_plugins" is disabled',
      );
    }

    const pluginId = normalizePluginId(input.pluginId.trim());
    const method = input.method.trim();
    if (pluginId.length === 0 || method.length === 0) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        'plugin_id and method must be non-empty',
      );
    }
    if (!isPublicPluginBackendMethodName(method)) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Invalid backend method name "${method}" on plugin "${pluginId}"`,
        { details: { pluginId, method } },
      );
    }

    const info = await this.plugins.getPluginInfo({ id: pluginId });
    if (!info.enabled || info.state !== 'ok') {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Plugin "${pluginId}" is not enabled`,
        { details: { pluginId } },
      );
    }

    const backendEntry = await this.plugins.backendEntry?.(pluginId);
    if (backendEntry === undefined) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Plugin "${pluginId}" does not declare a backend`,
        { details: { pluginId } },
      );
    }
    if (!backendEntry.enabled) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Backend on plugin "${pluginId}" is disabled until local-process trust is approved`,
        { details: { pluginId } },
      );
    }

    const handle = await this.getOrStartProcess(pluginId, backendEntry);
    throwIfSignalAborted(input.signal);

    const sessionCtx = await resolvePluginUiSessionContext(input.sessionId, {
      sessionManagerRef: this.sessionManagerRef,
      sessionIndexRef: this.sessionIndexRef,
      projectServiceRef: this.projectServiceRef,
    });
    const callCtx: PluginBackendCallContext = {
      caller: 'ui',
      pluginId,
      pluginRoot: backendEntry.pluginRoot,
      ...(sessionCtx !== undefined
        ? {
            sessionId: sessionCtx.sessionId,
            cwd: sessionCtx.cwd,
            workspaceRoot: sessionCtx.workspaceRoot,
          }
        : {}),
    };

    const timeoutMs = normalizeCallTimeoutMs(input.timeoutMs);
    const hasArgs = input.hasArgs ?? input.args !== undefined;
    return this.sendRpcRequest(
      handle,
      {
        type: 'call',
        method,
        ...(hasArgs ? { args: input.args, hasArgs: true } : {}),
        ctx: callCtx,
      },
      {
        method,
        timeoutMs,
        signal: input.signal,
      },
    );
  }

  async stopPlugin(pluginId: string): Promise<void> {
    const normalized = normalizePluginId(pluginId);
    await this.enqueueForPlugin(normalized, async () => {
      const existing = this.processes.get(normalized);
      if (existing === undefined) return;
      this.processes.delete(normalized);
      await this.terminateHandle(existing, `Plugin "${normalized}" backend stopped`);
    });
  }

  async stopAll(): Promise<void> {
    if (this.disposed) {
      await this.shutdownPromise;
      return;
    }
    const ids = Array.from(this.processes.keys());
    await Promise.allSettled(ids.map((id) => this.stopPlugin(id)));
  }

  private async getOrStartProcess(
    pluginId: string,
    entry: PluginBackendRuntimeEntry,
  ): Promise<PooledBackendProcess> {
    const targetSignature = computeBackendSignature(entry);
    let resolvedHandle: PooledBackendProcess | undefined;

    await this.enqueueForPlugin(pluginId, async () => {
      if (this.disposed) {
        throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Server is shutting down');
      }
      const existing = this.processes.get(pluginId);
      if (existing !== undefined) {
        if (!existing.closed && existing.signature === targetSignature) {
          resolvedHandle = existing;
          return;
        }
        this.processes.delete(pluginId);
        await this.terminateHandle(existing, `Plugin "${pluginId}" backend restarted`);
      }

      const spawned = await this.spawnBackendProcess(pluginId, entry, targetSignature);
      this.processes.set(pluginId, spawned);
      resolvedHandle = spawned;
    });

    return resolvedHandle!;
  }

  private async spawnBackendProcess(
    pluginId: string,
    entry: PluginBackendRuntimeEntry,
    signature: string,
  ): Promise<PooledBackendProcess> {
    const lease = await this.environmentResolver.acquireWhenReady(
      { environmentId: 'local' },
      ['process'],
    );
    let proc: IHostProcess | undefined;
    try {
      const env = mergeStdioEnv({ ...entry.env });
      const rawSpawned = await lease.environment.process!.spawn(entry.command, entry.args, {
        cwd: entry.cwd,
        env,
      });
      proc = lease.track(rawSpawned);
    } catch (error) {
      lease.dispose();
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Failed to start backend for plugin "${pluginId}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, details: { pluginId } },
      );
    }

    const handle: PooledBackendProcess = {
      pluginId,
      signature,
      lease,
      process: proc,
      pending: new Map(),
      stderrTail: '',
      closed: false,
    };

    const decoder = new StringDecoder('utf8');
    let stdoutBuffer = '';

    const handleLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const rawId = parsed['id'];
      if (typeof rawId !== 'string' && typeof rawId !== 'number') return;
      const key = String(rawId);
      const waiter = handle.pending.get(key);
      if (waiter === undefined) return;
      handle.pending.delete(key);
      waiter.cleanup();
      if (parsed['ok'] === true) {
        waiter.resolve(Object.hasOwn(parsed, 'result') ? parsed['result'] : null);
        return;
      }
      const message =
        typeof parsed['message'] === 'string' && parsed['message'].length > 0
          ? parsed['message']
          : `Backend call "${waiter.method}" failed on plugin "${pluginId}"`;
      waiter.reject(
        new Error2(ErrorCodes.VALIDATION_FAILED, message, {
          details: {
            pluginId,
            method: waiter.method,
            ...(typeof parsed['code'] === 'string' ? { backendCode: parsed['code'] } : {}),
          },
        }),
      );
    };

    const markUnexpectedClose = (reason?: Error): void => {
      if (handle.closed) return;
      handle.closed = true;
      if (this.processes.get(pluginId) === handle) {
        this.processes.delete(pluginId);
      }
      stdoutBuffer = drainNewlineFrames(stdoutBuffer + decoder.end(), handleLine);
      const trailing = stdoutBuffer.endsWith('\r') ? stdoutBuffer.slice(0, -1) : stdoutBuffer;
      stdoutBuffer = '';
      if (trailing.length > 0) {
        handleLine(trailing);
      }
      const stderrNote =
        handle.stderrTail.trim().length > 0 ? `: ${handle.stderrTail.trim()}` : '';
      const baseMsg =
        reason !== undefined
          ? `Backend process for plugin "${pluginId}" exited (${reason.message})${stderrNote}`
          : `Backend process for plugin "${pluginId}" closed unexpectedly${stderrNote}`;
      for (const [id, waiter] of Array.from(handle.pending.entries())) {
        handle.pending.delete(id);
        waiter.cleanup();
        waiter.reject(
          new Error2(ErrorCodes.VALIDATION_FAILED, baseMsg, {
            details: { pluginId, method: waiter.method },
          }),
        );
      }
      void proc!.dispose();
      lease.dispose();
    };

    proc.stdin.on('error', () => {});
    proc.stdout.on('data', (chunk: Buffer | string) => {
      if (handle.closed) return;
      stdoutBuffer = drainNewlineFrames(
        stdoutBuffer + (typeof chunk === 'string' ? chunk : decoder.write(chunk)),
        handleLine,
      );
    });
    proc.stdout.on('end', () => {
      markUnexpectedClose();
    });
    proc.stdout.on('error', (err: Error) => {
      markUnexpectedClose(err);
    });
    proc.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      handle.stderrTail += text;
      if (handle.stderrTail.length > STDERR_TAIL_CAPACITY) {
        handle.stderrTail = handle.stderrTail.slice(
          handle.stderrTail.length - STDERR_TAIL_CAPACITY,
        );
      }
    });
    proc.stderr.on('error', () => {});
    void proc.wait().then(
      () => markUnexpectedClose(),
      (err: unknown) =>
        markUnexpectedClose(err instanceof Error ? err : new Error(String(err))),
    );

    try {
      await this.sendRpcRequest(
        handle,
        { type: 'ping' },
        { method: '__ping__', timeoutMs: BACKEND_STARTUP_TIMEOUT_MS },
      );
    } catch (error) {
      await this.terminateHandle(handle, 'Backend startup failed');
      throw error;
    }

    return handle;
  }

  private sendRpcRequest(
    handle: PooledBackendProcess,
    frame: Record<string, unknown>,
    options: {
      readonly method: string;
      readonly timeoutMs: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<unknown> {
    if (handle.closed || this.disposed) {
      return Promise.reject(
        new Error2(
          ErrorCodes.VALIDATION_FAILED,
          `Backend process for plugin "${handle.pluginId}" is closed`,
          { details: { pluginId: handle.pluginId } },
        ),
      );
    }

    const requestId = `req_${++this.nextRequestSeq}`;
    const wireLine = `${JSON.stringify({ id: requestId, ...frame })}\n`;

    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (onAbort !== undefined && options.signal !== undefined) {
          options.signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      const sendCancelFrame = (): void => {
        if (handle.closed) return;
        try {
          handle.process.stdin.write(`${JSON.stringify({ type: 'cancel', id: requestId })}\n`);
        } catch {}
      };

      timer = setTimeout(() => {
        if (!handle.pending.delete(requestId)) return;
        cleanup();
        sendCancelFrame();
        reject(
          new Error2(
            ErrorCodes.VALIDATION_FAILED,
            `Backend method "${options.method}" on plugin "${handle.pluginId}" timed out after ${options.timeoutMs}ms`,
            { details: { pluginId: handle.pluginId, method: options.method } },
          ),
        );
      }, options.timeoutMs);
      timer.unref?.();

      if (options.signal !== undefined) {
        onAbort = () => {
          if (!handle.pending.delete(requestId)) return;
          cleanup();
          sendCancelFrame();
          reject(createAbortError(options.signal?.reason));
        };
        if (options.signal.aborted) {
          cleanup();
          reject(createAbortError(options.signal.reason));
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      handle.pending.set(requestId, {
        method: options.method,
        resolve,
        reject,
        cleanup,
      });

      handle.process.stdin.write(wireLine, (writeError) => {
        if (writeError !== null && writeError !== undefined) {
          if (!handle.pending.delete(requestId)) return;
          cleanup();
          reject(
            new Error2(
              ErrorCodes.VALIDATION_FAILED,
              `Failed writing to backend for plugin "${handle.pluginId}": ${writeError.message}`,
              { cause: writeError, details: { pluginId: handle.pluginId, method: options.method } },
            ),
          );
        }
      });
    });
  }

  private terminateHandle(handle: PooledBackendProcess, reason: string): Promise<void> {
    if (handle.stoppingPromise !== undefined) return handle.stoppingPromise;
    handle.closed = true;

    for (const [id, waiter] of Array.from(handle.pending.entries())) {
      handle.pending.delete(id);
      waiter.cleanup();
      waiter.reject(
        new Error2(ErrorCodes.VALIDATION_FAILED, reason, {
          details: { pluginId: handle.pluginId, method: waiter.method },
        }),
      );
    }

    handle.stoppingPromise = (async () => {
      try {
        handle.process.stdin.end();
      } catch {}
      try {
        if (!(await waitProcessExit(handle.process, BACKEND_SELF_EXIT_GRACE_MS))) {
          await handle.process.kill();
          if (!(await waitProcessExit(handle.process, BACKEND_KILL_GRACE_MS))) {
            await handle.process.kill('SIGKILL');
            await waitProcessExit(handle.process, BACKEND_KILL_GRACE_MS);
          }
        }
      } catch {}
      void handle.process.dispose();
      handle.lease.dispose();
    })();
    return handle.stoppingPromise;
  }

  private enqueueForPlugin(pluginId: string, work: () => Promise<void>): Promise<void> {
    const prev = this.pluginQueues.get(pluginId) ?? Promise.resolve();
    const run = prev.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.pluginQueues.set(pluginId, tail);
    void tail.then(() => {
      if (this.pluginQueues.get(pluginId) === tail) {
        this.pluginQueues.delete(pluginId);
      }
    });
    return run;
  }

  private shutdownAll(): Promise<void> {
    this.disposed = true;
    this.shutdownPromise ??= (async () => {
      const handles = Array.from(this.processes.values());
      this.processes.clear();
      await Promise.allSettled(
        handles.map((handle) => this.terminateHandle(handle, 'Server is shutting down')),
      );
    })();
    return this.shutdownPromise;
  }
}

async function waitProcessExit(proc: IHostProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    proc.wait().then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (!exited) return false;
  while (proc.isProcessGroupAlive?.() === true) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40).unref?.();
    });
  }
  return true;
}
