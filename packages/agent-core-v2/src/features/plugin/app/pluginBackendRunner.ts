import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

import { PLUGIN_BACKEND_RUNNER_SCRIPT } from './pluginBackendRunnerScript';
import { drainNewlineFrames } from './uiSessionContext';

export interface PluginBackendRunnerIo {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
}

export const KIMI_PLUGIN_BACKEND_MODULE_ENV = 'KIMI_PLUGIN_BACKEND_MODULE';
export const KIMI_PLUGIN_BACKEND_ENTRY_ENV = 'KIMI_PLUGIN_BACKEND_ENTRY';
export const KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE_ENV = 'KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE';

export function resolvePluginBackendRunnerScriptPath(kimiHomeDir: string): string {
  return path.join(kimiHomeDir, 'plugin-data', '_runtime', 'plugin-backend-runner.mjs');
}

export function ensurePluginBackendRunnerScriptSync(kimiHomeDir: string): string {
  const runnerPath = resolvePluginBackendRunnerScriptPath(kimiHomeDir);
  try {
    if (
      existsSync(runnerPath) &&
      readFileSync(runnerPath, 'utf8') === PLUGIN_BACKEND_RUNNER_SCRIPT
    ) {
      return runnerPath;
    }
    const parentDir = path.join(kimiHomeDir, 'plugin-data');
    const runtimeDir = path.dirname(runnerPath);
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      chmodSync(parentDir, 0o700);
      chmodSync(runtimeDir, 0o700);
    }
    const tmpPath = `${runnerPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmpPath, PLUGIN_BACKEND_RUNNER_SCRIPT, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, runnerPath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {}
      if (!existsSync(runnerPath)) {
        writeFileSync(runnerPath, PLUGIN_BACKEND_RUNNER_SCRIPT, {
          encoding: 'utf8',
          mode: 0o600,
        });
      }
    }
  } catch {}
  return runnerPath;
}

type BackendHandlerFn = (
  args: unknown,
  context: Record<string, unknown>,
  extra: { readonly signal: AbortSignal },
) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPublicPluginBackendMethodName(name: string): boolean {
  return name.length > 0 && name !== 'then' && !name.startsWith('_');
}

function collectBackendMethods(loaded: unknown): Record<string, BackendHandlerFn> {
  const handlers = Object.create(null) as Record<string, BackendHandlerFn>;
  const registerFrom = (source: unknown): void => {
    if (!isRecord(source)) return;
    for (const [key, candidate] of Object.entries(source)) {
      if (!isPublicPluginBackendMethodName(key) || typeof candidate !== 'function') continue;
      handlers[key] = candidate as BackendHandlerFn;
    }
  };
  if (isRecord(loaded)) {
    for (const [key, candidate] of Object.entries(loaded)) {
      if (key === 'default') continue;
      if (isPublicPluginBackendMethodName(key) && typeof candidate === 'function') {
        handlers[key] = candidate as BackendHandlerFn;
      }
    }
    const def = loaded['default'];
    if (isRecord(def)) {
      if (isRecord(def['methods'])) {
        registerFrom(def['methods']);
      }
      for (const [key, candidate] of Object.entries(def)) {
        if (key === 'methods') continue;
        if (isPublicPluginBackendMethodName(key) && typeof candidate === 'function') {
          handlers[key] = candidate as BackendHandlerFn;
        }
      }
    }
  }
  return handlers;
}

export async function runPluginBackendServer(
  entryPath: string,
  io?: PluginBackendRunnerIo,
): Promise<void> {
  const input = io?.stdin ?? process.stdin;
  const output = io?.stdout ?? process.stdout;
  const writeRaw = output.write.bind(output) as (chunk: string) => boolean;
  if (io === undefined) {
    process.stdout.write = process.stderr.write.bind(process.stderr);
  }

  const loaded: unknown = await import(pathToFileURL(entryPath).href);
  const handlers = collectBackendMethods(loaded);
  const inFlightControllers = new Map<string, AbortController>();

  const send = (payload: Record<string, unknown>): void => {
    const serialized = JSON.stringify(payload);
    writeRaw(`${serialized ?? 'null'}\n`);
  };

  const handleMessage = async (msg: unknown): Promise<void> => {
    if (!isRecord(msg)) return;
    const msgType = typeof msg['type'] === 'string' ? msg['type'] : 'call';
    if (msgType === 'cancel') {
      const targetId = msg['id'];
      if (typeof targetId === 'string' || typeof targetId === 'number') {
        inFlightControllers.get(String(targetId))?.abort();
      }
      return;
    }
    if (!Object.hasOwn(msg, 'id')) return;
    const id = msg['id'];
    if (typeof id !== 'string' && typeof id !== 'number') return;
    if (msgType === 'ping') {
      send({ id, ok: true, methods: Object.keys(handlers) });
      return;
    }
    const method = typeof msg['method'] === 'string' ? msg['method'].trim() : '';
    const handler =
      isPublicPluginBackendMethodName(method) && Object.hasOwn(handlers, method)
        ? handlers[method]
        : undefined;
    if (handler === undefined) {
      send({
        id,
        ok: false,
        code: 'METHOD_NOT_FOUND',
        message: `Backend method "${method}" was not found`,
      });
      return;
    }
    const callArgs =
      msg['hasArgs'] === true ? msg['args'] : Object.hasOwn(msg, 'args') ? msg['args'] : {};
    const callCtx = isRecord(msg['ctx']) ? { ...msg['ctx'] } : {};
    const controller = new AbortController();
    const key = String(id);
    inFlightControllers.set(key, controller);
    try {
      const out = await handler(callArgs, callCtx, { signal: controller.signal });
      send({ id, ok: true, result: out === undefined ? null : out });
    } catch (error) {
      send({
        id,
        ok: false,
        code: 'EXECUTION_ERROR',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlightControllers.delete(key);
    }
  };

  await new Promise<void>((resolveRun) => {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let pendingCount = 0;
    let ended = false;

    const maybeFinish = (): void => {
      if (ended && pendingCount === 0) {
        input.off('data', onData);
        input.off('end', onEnd);
        resolveRun();
      }
    };

    const processLine = (line: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        send({ id: null, ok: false, code: 'PARSE_ERROR', message: 'Invalid backend frame JSON' });
        return;
      }
      pendingCount += 1;
      void handleMessage(parsed).finally(() => {
        pendingCount -= 1;
        maybeFinish();
      });
    };

    const onData = (chunk: Buffer | string): void => {
      buffer = drainNewlineFrames(
        buffer + (typeof chunk === 'string' ? chunk : decoder.write(chunk)),
        processLine,
      );
    };

    const onEnd = (): void => {
      buffer = drainNewlineFrames(buffer + decoder.end(), processLine);
      const trailing = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      buffer = '';
      if (trailing.length > 0) {
        processLine(trailing);
      }
      ended = true;
      maybeFinish();
    };

    input.on('data', onData);
    input.on('end', onEnd);
    if (typeof input.resume === 'function') {
      input.resume();
    }
  });
}
