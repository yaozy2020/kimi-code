import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { join } from 'node:path';

import { app } from 'electron';

const SAMPLING_INTERVAL_US = 200;
const PROFILE_MS = 8_000;
const TRACE_MS = 5_000;
const QUIT_POLL_MS = 50;
const QUIT_POLL_FALLBACK_MS = 5_000;
const TRACE_CATEGORIES = [
  'toplevel', 'blink', 'blink.user_timing', 'devtools.timeline', 'loading', 'navigation', 'v8', 'cc',
  'disabled-by-default-v8.cpu_profiler', 'disabled-by-default-v8.compile',
];

const profileDir = process.env['KIMI_PERF_CPU_PROFILE_DIR'];
if (profileDir !== undefined) {
  const session = new Session();
  session.connect();
  session.post('Profiler.enable');
  session.post('Profiler.setSamplingInterval', { interval: SAMPLING_INTERVAL_US });
  session.post('Profiler.start');
  setTimeout(() => {
    session.post('Profiler.stop', (error, result) => {
      if (error !== null) return;
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(join(profileDir, `main-${process.pid}.cpuprofile`), JSON.stringify(result.profile));
    });
  }, PROFILE_MS);
}

export function delayMainForPerf(): void {
  const delayMs = Number(process.env['KIMI_PERF_DELAY_MAIN_MS'] ?? 0);
  const until = performance.now() + delayMs;
  while (performance.now() < until);
}

export function quitOnPerfRequest(onStartupStep: (listener: (entry: { step: string }) => void) => () => void): void {
  const request = process.env['KIMI_PERF_QUIT_FILE'];
  if (request === undefined) return;
  let polling = false;
  const poll = (): void => {
    if (polling) return;
    polling = true;
    setInterval(() => {
      if (!existsSync(request)) return;
      rmSync(request, { force: true });
      app.quit();
    }, QUIT_POLL_MS);
  };
  onStartupStep((entry) => {
    if (entry.step === 'session-visible') poll();
  });
  setTimeout(poll, QUIT_POLL_FALLBACK_MS);
}

const traceFile = process.env['KIMI_PERF_TRACE_FILE'];
if (traceFile !== undefined) {
  app.once('browser-window-created', (_event, win) => {
    const { debugger: devtools } = win.webContents;
    devtools.attach('1.3');
    const readStream = async (handle: string): Promise<string> => {
      const { data, eof } = (await devtools.sendCommand('IO.read', { handle, size: 1_048_576 })) as { data: string; eof: boolean };
      return eof ? data : data + (await readStream(handle));
    };
    devtools.on('message', (_message, method, params: { stream?: string }) => {
      if (method !== 'Tracing.tracingComplete' || params.stream === undefined) return;
      void readStream(params.stream).then((text) => writeFileSync(traceFile, text));
    });
    void devtools.sendCommand('Tracing.start', {
      transferMode: 'ReturnAsStream',
      streamFormat: 'json',
      traceConfig: { includedCategories: TRACE_CATEGORIES },
    });
    setTimeout(() => void devtools.sendCommand('Tracing.end'), TRACE_MS);
  });
}
