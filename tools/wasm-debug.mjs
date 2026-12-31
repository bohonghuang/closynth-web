import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const debugSections = new Set(['name', 'clysm.sources']);
const header = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);

export function stripWasmDebug(path) {
  const wasm = readFileSync(path);
  if (!wasm.subarray(0, header.length).equals(header)) throw new Error(`Invalid WASM header: ${path}`);
  let offset = header.length;

  function readU32(end) {
    let value = 0;
    for (let shift = 0; shift <= 28 && offset < end; shift += 7) {
      const byte = wasm[offset++];
      if (shift === 28 && byte > 15) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error(`Invalid WASM section length: ${path}`);
  }

  const kept = [];
  let keptStart = 0;
  while (offset < wasm.length) {
    const start = offset;
    const id = wasm[offset++];
    const size = readU32(wasm.length);
    const end = offset + size;
    if (end > wasm.length) throw new Error(`Truncated WASM section: ${path}`);
    if (id === 0) {
      const nameLength = readU32(end);
      if (offset + nameLength > end) throw new Error(`Truncated WASM section name: ${path}`);
      if (debugSections.has(wasm.toString('utf8', offset, offset + nameLength))) {
        kept.push(wasm.subarray(keptStart, start));
        keptStart = end;
      }
    }
    offset = end;
  }
  if (kept.length) {
    kept.push(wasm.subarray(keptStart));
    const stripped = Buffer.concat(kept);
    writeFileSync(path, stripped);
    console.log(`Stripped WASM debug sections: ${wasm.length} -> ${stripped.length} bytes`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const path = process.argv[2];
  const wasm = new WebAssembly.Module(readFileSync(path));
  for (const name of debugSections) {
    if (WebAssembly.Module.customSections(wasm, name).length) throw new Error(`${path}: unexpected WASM section ${name}`);
  }
  console.log(`${path}: valid WASM; no name or clysm.sources sections`);
}
