import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const clysm = resolve(cwd, process.env.CLYSM_ROOT || join(homedir(), 'Projects/Common Lisp/clysm'));
const quicklisp = resolve(cwd, process.env.QUICKLISP_HOME || join(homedir(), '.quicklisp'));
const engine = join(cwd, 'public/engine');
mkdirSync(engine, { recursive: true });
const result = spawnSync(join(clysm, 'bin/clysm'), [
  'build', '--load', 'tools/clysm-setup.lisp', '--asd', './closynth-web.asd',
  '--system', 'closynth-web', '-o', 'public/engine/closynth.wasm',
], { cwd, env: { ...process.env, CLYSM_ROOT: clysm, QUICKLISP_HOME: quicklisp }, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const host = join(engine, 'clysm');
mkdirSync(join(host, 'web'), { recursive: true });
for (const path of ['web/lib.mjs', 'common.mjs', 'jsffi.mjs']) {
  copyFileSync(join(clysm, 'host', path), join(host, path));
}
