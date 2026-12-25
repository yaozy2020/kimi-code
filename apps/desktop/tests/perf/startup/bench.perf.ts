import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';

import { startHttpFixture } from '@moonshot-ai/testkit/fixtures';
import { expect, it } from 'vitest';

import { profileAt, recordLaunch, type LaunchOptions, type MeasuredLaunch, type Profile, type StartupSteps } from './desktop';
import { seedProfile } from './profile';

const WARMUP_LINGER_MS = 6_000;
const PROFILE_LINGER_MS = 9_000;
const CLOUD_DELAY_MS = 100;

interface Variant extends LaunchOptions {
  readonly app: string;
  readonly profile?: Profile;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

const candidate = required('PERF_STARTUP_APP');
const reference = process.env['PERF_REFERENCE_APP'];
const mode = required('PERF_BENCH_MODE');
const rounds = Number(required('PERF_STARTUP_RUNS'));
const out = required('PERF_SAMPLES_DIR');
const profileRoot = required('PERF_STARTUP_PROFILE');
const profile = profileAt(profileRoot);
const referenceProfile: Profile = { ...profileAt(`${profileRoot}-reference`), projects: profile.projects };

function delayed(where: 'MAIN' | 'CONFIG', ms: number): Variant {
  return { app: candidate, env: { [`KIMI_PERF_DELAY_${where}_MS`]: String(ms) } };
}

function variantsOf(name: string): Record<string, Variant> {
  if (name === 'baseline') return { candidate: { app: candidate } };
  if (name === 'validate-main') return { base: { app: candidate }, 'main+50': delayed('MAIN', 50), 'main+200': delayed('MAIN', 200) };
  if (name === 'validate-config') return { base: { app: candidate }, 'config+50': delayed('CONFIG', 50), 'config+200': delayed('CONFIG', 200) };
  if (name === 'compare') return { reference: { app: required('PERF_REFERENCE_APP'), profile: referenceProfile }, candidate: { app: candidate } };
  throw new Error(`Unknown PERF_BENCH_MODE: ${name}`);
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length % 2 === 1 ? sorted[Math.floor(middle)]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function summarize(samples: readonly StartupSteps[]): Record<string, { median: number; min: number; max: number; n: number }> {
  const steps = [...new Set(samples.flatMap((sample) => Object.keys(sample)))];
  return Object.fromEntries(steps.map((step) => {
    const values = samples.map((sample) => sample[step]).filter((value) => value !== undefined);
    return [step, { median: median(values), min: Math.min(...values), max: Math.max(...values), n: values.length }];
  }));
}

function screenshot(path: string): void {
  if (process.platform === 'linux') spawnSync('import', ['-window', 'root', path], { stdio: 'ignore' });
  if (process.platform === 'darwin') spawnSync('/usr/sbin/screencapture', ['-x', path], { stdio: 'ignore' });
}

it('records launches until the session is on screen', async () => {
  mkdirSync(out, { recursive: true });
  const cloud = await startHttpFixture((request, response) => {
    request.resume();
    setTimeout(() => {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
    }, CLOUD_DELAY_MS);
  });
  const launch = (variant: Variant, extra: LaunchOptions = {}): Promise<MeasuredLaunch> => recordLaunch(variant.app, variant.profile ?? profile, {
    ...variant,
    ...extra,
    env: { KIMI_CODE_BASE_URL: cloud.origin, ...variant.env, ...extra.env },
  });
  const samples: Record<string, StartupSteps[]> = {};
  try {
    if (!existsSync(join(profile.home, 'config.toml'))) await seedProfile(reference ?? candidate, profile, Number(process.env['PERF_STARTUP_SESSIONS'] ?? 320));
    if (mode === 'seed') return;

    const variants = Object.entries(variantsOf(mode));
    if (mode === 'compare') {
      cpSync(profile.home, referenceProfile.home, { recursive: true, preserveTimestamps: true });
      cpSync(profile.userData, referenceProfile.userData, { recursive: true, preserveTimestamps: true });
    }
    for (const { app, profile: own } of new Map(variants.map(([, variant]) => [variant.app, variant])).values()) {
      for (let warmup = 0; warmup < 2; warmup += 1) {
        await launch({ app, profile: own }, { lingerMs: WARMUP_LINGER_MS, onVisible: () => screenshot(join(out, `visible-${warmup}.png`)) });
      }
    }
    for (let round = 0; round < rounds; round += 1) {
      const shift = round % variants.length;
      const rotated = [...variants.slice(shift), ...variants.slice(0, shift)];
      for (const [name, variant] of rotated) {
        const load = loadavg()[0]!;
        const { steps, log } = await launch(variant);
        (samples[name] ??= []).push(steps);
        writeFileSync(join(out, `${String(round).padStart(2, '0')}-${name}.log`), `load=${load}\n${log}`);
      }
    }
    if (process.env['PERF_CPU_PROFILE'] === '1') {
      const dir = join(out, 'profiles');
      mkdirSync(dir, { recursive: true });
      const traced = await launch({ app: candidate }, {
        lingerMs: PROFILE_LINGER_MS,
        env: { KIMI_PERF_TRACE_FILE: join(dir, 'trace.json') },
      });
      writeFileSync(join(dir, 'trace.log'), traced.log);
      const active = await launch({ app: candidate }, { lingerMs: PROFILE_LINGER_MS, env: { KIMI_PERF_ACTIVITY_FILE: join(dir, 'activity.log') } });
      writeFileSync(join(dir, 'activity-startup.log'), active.log);
      const rendered = await launch({ app: candidate }, { lingerMs: PROFILE_LINGER_MS, env: { KIMI_PERF_RENDERER_PROFILE: join(dir, 'renderer.cpuprofile') } });
      writeFileSync(join(dir, 'renderer.log'), rendered.log);
      const sampled = await launch({ app: candidate }, { lingerMs: PROFILE_LINGER_MS, env: { KIMI_PERF_CPU_PROFILE_DIR: dir } });
      writeFileSync(join(dir, 'main.log'), sampled.log);
    }
    for (const [name, values] of Object.entries(samples)) {
      expect(values, `${name} launches`).toHaveLength(rounds);
    }
  } finally {
    const report = Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, { summary: summarize(values), samples: values }]));
    writeFileSync(join(out, 'startup.json'), `${JSON.stringify({ platform: process.platform, cpu: cpus()[0]?.model, cores: cpus().length, memMb: Math.round(totalmem() / 1048576), mode, report }, null, 2)}\n`);
    for (const [name, values] of Object.entries(samples)) {
      process.stdout.write(`\n${name} (ms since launch)\n`);
      for (const [step, stats] of Object.entries(summarize(values))) {
        process.stdout.write(`${step.padEnd(18)}${String(stats.median).padStart(8)}  ${stats.min}..${stats.max}  n=${stats.n}\n`);
      }
    }
    if (existsSync(join(profile.home, 'logs'))) cpSync(join(profile.home, 'logs'), join(out, 'logs'), { recursive: true });
    await cloud.close();
  }
});
