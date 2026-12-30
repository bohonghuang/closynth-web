/// <reference lib="webworker" />
import { loadEngine } from './load-engine.ts';
import { reason } from './protocol.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async ({ data: { module, hostUrl } }: MessageEvent<{ module: WebAssembly.Module; hostUrl: string }>) => {
  try {
    const engine = await loadEngine(module, hostUrl);
    scope.postMessage({ formats: engine.backendFormats() });
  } catch (error) {
    scope.postMessage({ error: reason(error) });
  }
};
