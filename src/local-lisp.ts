import packageSource from '../lisp/package.lisp?raw';
import scopeSource from '../lisp/scope-trigger.lisp?raw';
import waveformsSource from '../lisp/waveforms.lisp?raw';
import bridgeSource from '../lisp/bridge.lisp?raw';
import type { Engine } from './protocol.ts';

export function loadProjectLisp(runtime: { exports: Engine; eval(source: string): string }): Engine {
  const previous = Object.entries(runtime.exports);
  // Clysm eval interprets Lisp. Keep the sample loops in WASM unless explicitly editing DSP.
  const sources = import.meta.env.VITE_RELOAD_WAVEFORM_DSP === '1'
    ? [packageSource, scopeSource, waveformsSource, bridgeSource]
    : [packageSource, bridgeSource];
  // Bridge exports must be re-registered: static WASM calls need not follow Lisp redefinitions.
  for (const source of sources) {
    const quoted = source.replace(/[\\"]/g, '\\$&');
    const loaded = runtime.eval(`(let ((*package* (find-package :cl-user)))
      (with-input-from-string (source "${quoted}")
        (loop for form = (read source nil source) until (eq form source) do (eval form)))
      t)`);
    if (loaded.trim() !== 'T') throw new Error(`Could not load local Closynth Lisp: ${loaded.trim()}`);
  }
  if (previous.some(([name, value]) => runtime.exports[name as keyof Engine] === value)) {
    throw new Error('Local Closynth Lisp did not replace all cached engine exports.');
  }
  return runtime.exports;
}
