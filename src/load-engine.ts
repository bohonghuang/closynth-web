import { engineExports } from './engine-exports.ts';
import type { Engine } from './protocol.ts';

interface ClysmEngine {
  exports: Engine;
  eval(source: string): string;
}

export async function loadEngine(module: WebAssembly.Module, hostUrl: string): Promise<Engine> {
  const { loadSync } = await import(/* @vite-ignore */ hostUrl) as {
    loadSync(module: WebAssembly.Module): ClysmEngine;
  };
  return engineExports(loadSync(module));
}
