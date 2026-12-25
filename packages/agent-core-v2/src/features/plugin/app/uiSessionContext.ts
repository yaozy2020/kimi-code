import type { LiveRef } from '#/_base/di/instantiation';
import type { IDisposable } from '#/_base/di/lifecycle';
import type { IFlagService } from '#/app/flag/flag';
import type { IProjectService } from '#/app/project/project';
import type { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import type { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';

import { UI_PLUGINS_FLAG_ID } from './flag';
import type { IPluginService } from './plugin';
import { normalizePluginId, type PluginMutation } from './types';
import type { IPluginUiGovernanceService } from './uiGovernance';

export interface ResolvedPluginUiSessionContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly workspaceRoot: string;
}

export function drainNewlineFrames(
  buffer: string,
  onLine: (line: string) => void,
): string {
  let cursor = 0;
  for (;;) {
    const newlineIdx = buffer.indexOf('\n', cursor);
    if (newlineIdx === -1) break;
    const rawLine = buffer.slice(cursor, newlineIdx);
    cursor = newlineIdx + 1;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length > 0) {
      onLine(line);
    }
  }
  return cursor === 0 ? buffer : buffer.slice(cursor);
}

export function subscribePluginUiRuntimeInvalidation(
  register: <T extends IDisposable>(disposable: T) => T,
  deps: {
    readonly plugins: IPluginService;
    readonly uiGovernanceRef?: LiveRef<IPluginUiGovernanceService>;
    readonly flagsRef?: LiveRef<IFlagService>;
  },
  onInvalidatePlugin: (pluginId: string) => void,
  onInvalidateAll: () => Promise<void>,
  onMutated?: (pluginId: string, kind: PluginMutation['kind']) => void,
): void {
  register(
    deps.plugins.onDidMutate((ev) => {
      const pluginId = normalizePluginId(ev.mutation.id);
      if (onMutated !== undefined) {
        onMutated(pluginId, ev.mutation.kind);
      } else {
        onInvalidatePlugin(pluginId);
      }
    }),
  );

  register(
    deps.plugins.onDidReload((ev) => {
      ev.waitUntil(onInvalidateAll());
    }),
  );
  const attachGovernance = (governance: IPluginUiGovernanceService): void => {
    register(
      governance.onDidChange((ev) => {
        if (ev.kind === 'governance' || ev.kind === 'remove') {
          onInvalidatePlugin(normalizePluginId(ev.pluginId));
        }
      }),
    );
  };
  if (deps.uiGovernanceRef?.current !== undefined) {
    attachGovernance(deps.uiGovernanceRef.current);
  } else if (deps.uiGovernanceRef !== undefined) {
    let attached = false;
    register(
      deps.uiGovernanceRef.onDidChange(() => {
        if (!attached && deps.uiGovernanceRef?.current !== undefined) {
          attached = true;
          attachGovernance(deps.uiGovernanceRef.current);
        }
      }),
    );
  }

  const attachFlags = (flags: IFlagService): void => {
    if (typeof flags.onDidChangeFlags === 'function') {
      register(
        flags.onDidChangeFlags(() => {
          if (!flags.enabled(UI_PLUGINS_FLAG_ID)) {
            void onInvalidateAll();
          }
        }),
      );
    }
  };
  if (deps.flagsRef?.current !== undefined) {
    attachFlags(deps.flagsRef.current);
  } else if (deps.flagsRef !== undefined) {
    let attached = false;
    register(
      deps.flagsRef.onDidChange(() => {
        if (!attached && deps.flagsRef?.current !== undefined) {
          attached = true;
          attachFlags(deps.flagsRef.current);
        }
      }),
    );
  }
}

export async function resolvePluginUiSessionContext(
  rawSessionId: string | undefined,
  deps: {
    readonly sessionManagerRef?: LiveRef<ISessionManager>;
    readonly sessionIndexRef?: LiveRef<ISessionIndex>;
    readonly projectServiceRef?: LiveRef<IProjectService>;
  },
): Promise<ResolvedPluginUiSessionContext | undefined> {
  const sessionId = rawSessionId?.trim() ?? '';
  if (sessionId.length === 0) return undefined;

  const live = deps.sessionManagerRef?.current?.get(sessionId);
  if (live !== undefined) {
    try {
      const sessionCtx = live.accessor.get(ISessionContext);
      let cwd = sessionCtx.cwd;
      try {
        cwd = live.accessor.get(ISessionWorkspaceContext).workDir || cwd;
      } catch {}
      const project = await deps.projectServiceRef?.current
        ?.get(sessionCtx.workspaceId)
        .catch(() => undefined);
      return {
        sessionId: sessionCtx.sessionId,
        cwd,
        workspaceRoot: project?.root ?? cwd,
      };
    } catch {}
  }

  const indexed = await deps.sessionIndexRef?.current?.get(sessionId).catch(() => undefined);
  if (indexed !== undefined) {
    const project = await deps.projectServiceRef?.current
      ?.get(indexed.projectId)
      .catch(() => undefined);
    const indexedCwd = indexed.cwd ?? project?.root;
    if (indexedCwd !== undefined) {
      return {
        sessionId: indexed.id,
        cwd: indexedCwd,
        workspaceRoot: project?.root ?? indexedCwd,
      };
    }
  }

  return undefined;
}
