// 台架进程托管：以子进程启动 tools/fixture.mjs，读取首行公布的端口地址。
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..');
export const DEFAULT_FIXTURE = join(REPO_ROOT, 'fixtures', 'session.json');

export function startBenchProcess({ fixturePath = DEFAULT_FIXTURE, cwd = REPO_ROOT, label = 'bench' } = {}) {
  const child = spawn(process.execPath, [join(REPO_ROOT, 'tools', 'fixture.mjs'), fixturePath], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  let stdout = '';
  let stderr = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 启动超时：未读到地址行`)), 15000);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const line = stdout.split('\n').find((l) => l.trim().startsWith('{'));
      if (line) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(new Error(`${label} 地址行不是合法 JSON：${line} (${err.message})`));
        }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} 提前退出 code=${code}；stderr=${stderr.slice(-800)}`));
    });
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  return {
    label,
    child,
    ready,
    async addresses() { return ready; },
    async stop() {
      if (child.killed || child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

export async function readAddressesFile(path) {
  const raw = await readFile(path, 'utf8');
  return JSON.parse(raw);
}
