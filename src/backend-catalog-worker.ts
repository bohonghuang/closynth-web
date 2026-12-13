/// <reference lib="webworker" />
import { reason, type Engine } from './protocol.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async ({ data: { module, hostUrl } }: MessageEvent<{ module: WebAssembly.Module; hostUrl: string }>) => {
  try {
    // The generated host is served from the deployment's runtime asset URL.
    const { loadSync } = await import(/* @vite-ignore */ hostUrl) as {
      loadSync(module: WebAssembly.Module): { exports: Engine };
    };
    scope.postMessage({ formats: loadSync(module).exports.backendFormats() });
  } catch (error) {
    scope.postMessage({ error: reason(error) });
  }
};
