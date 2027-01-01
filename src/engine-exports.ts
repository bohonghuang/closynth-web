import type { Engine } from './protocol.ts';

export function engineExports(runtime: { exports: Engine }): Engine {
  return runtime.exports;
}
