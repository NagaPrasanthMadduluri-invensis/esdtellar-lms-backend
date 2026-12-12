/**
 * Node's own `require`, even under Jest.
 *
 * pg-boss 12 and pdfjs-dist ship ES modules only. Node ≥ 22.12 can `require`
 * an ES module (no top-level await), which is how the compiled CommonJS
 * server loads them. Jest replaces `require` and `module.createRequire` with
 * its own, which cannot; `process.getBuiltinModule` reaches the real one.
 */
import * as nodeModule from 'node:module';

export function nativeCreateRequire(): typeof nodeModule.createRequire {
  const get = (process as unknown as { getBuiltinModule?: (id: string) => typeof nodeModule }).getBuiltinModule;
  return get ? get('node:module').createRequire : nodeModule.createRequire;
}

/** `require(id)` resolved from `from` (a file path), with Node's loader. */
export function nativeRequire<T>(id: string, from: string = __filename): T {
  return nativeCreateRequire()(from)(id) as T;
}
