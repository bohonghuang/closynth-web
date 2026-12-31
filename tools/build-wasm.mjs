import { spawnSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripWasmDebug } from './wasm-debug.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const clysmBin = (process.env.PATH ?? '').split(delimiter).map(dir => resolve(dir, 'clysm')).find(path => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
});
if (!clysmBin) throw new Error('Install Clysm and put clysm on PATH');
const clysm = dirname(dirname(realpathSync(clysmBin)));
const quicklisp = resolve(cwd, process.env.QUICKLISP_HOME || join(homedir(), '.quicklisp'));
const engine = join(cwd, 'public/engine');
const wasm = join(engine, 'closynth.wasm');
const release = process.env.CLOSYNTH_RELEASE === '1';
mkdirSync(engine, { recursive: true });

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd, env: { ...process.env, QUICKLISP_HOME: quicklisp }, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(clysmBin, [
  'build', '--load', 'tools/clysm-setup.lisp', '--asd', './closynth-web.asd',
  '--system', 'closynth-web', ...(release ? ['--shake'] : []), '-o', wasm,
]);
if (release) {
  // Clysm's OPTIMIZE proclamations only affect SAFETY; optimize the linked module instead.
  console.log('Optimizing the linked WASM with Binaryen -O3');
  run(process.execPath, [join(clysm, 'tools/wasm-opt.mjs'), '--wasm-opt=-O3', wasm]);
  stripWasmDebug(wasm);
}

const host = join(engine, 'clysm');
mkdirSync(join(host, 'web'), { recursive: true });
for (const path of ['web/lib.mjs', 'common.mjs', 'jsffi.mjs']) {
  copyFileSync(join(clysm, 'host', path), join(host, path));
}
