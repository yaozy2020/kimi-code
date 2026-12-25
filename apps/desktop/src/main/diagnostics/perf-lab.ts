import { mkdirSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { join } from 'node:path';

const SAMPLING_INTERVAL_US = 200;
const PROFILE_MS = 8_000;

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
