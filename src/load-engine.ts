import { loadProjectLisp } from './local-lisp.ts';
import type { Engine } from './protocol.ts';

interface ClysmEngine {
  exports: Engine;
  eval(source: string): string;
}

export async function loadEngine(module: WebAssembly.Module, hostUrl: string): Promise<Engine> {
  const { loadSync } = await import(/* @vite-ignore */ hostUrl) as {
    loadSync(module: WebAssembly.Module): ClysmEngine;
  };
  const runtime = loadSync(module);
  return import.meta.env.MODE === 'local-lisp' ? loadProjectLisp(runtime) : runtime.exports;
}
