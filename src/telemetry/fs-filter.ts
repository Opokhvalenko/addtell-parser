/*
 * Which file-system calls may leave the process as a span (B9, internship lecture 8).
 *
 * `@opentelemetry/instrumentation-fs` makes a span for every wrapped call inside a request:
 * static files, but also existence checks and lazy module reads. Only the app's own file work
 * is kept, and the file path itself is never exported: a span gets a fixed area label instead.
 *
 * No I/O (fs calls here would be traced too), synchronous, and nothing throws. A
 * throwing hook counts as «trace it» in the library, so every failure here means «no area».
 *
 * Only calls through the `fs` module object are seen (`fs.promises.*`, `import * as fs`):
 * ESM named bindings such as `import { readFile } from "node:fs"` are not patched.
 */
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AttributeValue } from "@opentelemetry/api";

/** Tracer name of the library: what `FsSpanFilter` (sanitize.ts) recognises its spans by. */
export const FS_SCOPE = "@opentelemetry/instrumentation-fs";
/** The library names a span `fs <function>`. */
export const FS_SPAN_PREFIX = "fs ";

/** Files served by the static plugin (`plugins/static-public.plugin.ts`). */
export const FS_AREA_STATIC = "static";
export type FsArea = typeof FS_AREA_STATIC;

/** Span attribute that carries the area; the only fs attribute that is exported. */
export const FS_AREA_ATTRIBUTE = "adtell.fs.area";

/**
 * Existence checks, link lookups and directory listings: the static plugin runs them on every
 * request, also for missing files (404s with attacker-chosen names), so they are never exported.
 * Base names; the sync variants are derived.
 */
export const FS_PROBES: readonly string[] = [
  "access",
  "exists",
  "lstat",
  "opendir",
  "readdir",
  "readlink",
  "realpath",
  "realpath.native",
  "stat",
];

/** `realpath.native` → `realpathSync.native`, as the library names it. */
const syncName = (name: string): string => name.replace(/^[^.]+/, (base) => `${base}Sync`);

const PROBE_NAMES: ReadonlySet<string> = new Set(FS_PROBES.flatMap((n) => [n, syncName(n)]));

export const isFsProbe = (functionName: string): boolean => PROBE_NAMES.has(functionName);

// The app never calls process.chdir, so both are fixed at start
const APP_CWD = process.cwd();
const PUBLIC_ROOT = resolve(APP_CWD, "public");

const NODE_MODULES = "node_modules";

/** The path argument as a string, or null when it is not a usable path. */
function pathOf(arg: unknown): string | null {
  let path: string | null = null;
  if (typeof arg === "string") path = arg;
  // Buffer is a Uint8Array; fs accepts both, and a view is decoded without a copy
  else if (arg instanceof Uint8Array) {
    path = Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength).toString("utf8");
  }
  // Throws for a non-`file:` URL and (on POSIX) for one with a host: caught by fsAreaOf
  else if (arg instanceof URL) path = fileURLToPath(arg);
  if (path === null || path === "" || path.includes("\0")) return null;
  return path;
}

/**
 * The area of an fs call from its arguments: `static` for a path in `public/` (the root
 * itself included), otherwise null. Paths are resolved (`..` removed), symlinks are not: no
 * path is exported, so a wrong label cannot leak anything.
 */
export function fsAreaOf(
  args: ArrayLike<unknown>,
  root: string = PUBLIC_ROOT,
  cwd: string = APP_CWD,
): FsArea | null {
  try {
    const raw = pathOf(args[0]);
    if (raw === null) return null;
    const path = resolve(cwd, raw);
    if (path !== root && !path.startsWith(root + sep)) return null;
    // Only the part below the root: a deploy folder named node_modules must not hide public/
    const below = path.slice(root.length + sep.length);
    return below.split(sep).includes(NODE_MODULES) ? null : FS_AREA_STATIC;
  } catch {
    return null;
  }
}

type FsHookInfo = { args: ArrayLike<unknown> };

/**
 * `createHook`: no span when the first argument is not a path (an fd, a FileHandle). Kept to
 * that: `false` makes the library run a callback call with tracing suppressed, and the
 * suppression then reaches whatever the callback does. Everything else is decided at export
 * (`FsSpanFilter`), where the result is known.
 */
export function fsCreateHook(_functionName: string, { args }: FsHookInfo): boolean {
  try {
    return pathOf(args[0]) !== null;
  } catch {
    return false;
  }
}

/** `endHook`: labels the span with its area. A span left without one is dropped at export. */
export function fsEndHook(
  _functionName: string,
  {
    args,
    span,
  }: FsHookInfo & { span: { setAttribute(key: string, value: AttributeValue): unknown } },
): void {
  const area = fsAreaOf(args);
  if (area !== null) span.setAttribute(FS_AREA_ATTRIBUTE, area);
}
