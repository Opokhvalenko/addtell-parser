import { isIP } from "node:net";
import { type Attributes, type AttributeValue, type Context, SpanKind } from "@opentelemetry/api";
import type { ExportResult } from "@opentelemetry/core";
import type { LogRecordExporter, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type {
  ReadableSpan,
  Span,
  SpanExporter,
  SpanProcessor,
  TimedEvent,
} from "@opentelemetry/sdk-trace";
import {
  FS_AREA_ATTRIBUTE,
  FS_AREA_STATIC,
  FS_SCOPE,
  FS_SPAN_PREFIX,
  isFsProbe,
} from "./fs-filter.js";

/*
 * Everything exported leaves for a third party (Grafana Cloud). The rules here keep out what
 * may identify a person or carry a secret: query strings, IP addresses, headers, database
 * queries with their values, and error messages that quote arguments (Prisma, ClickHouse).
 */

/** Attribute families that describe a request, a peer or a query. Only listed keys survive. */
const GUARDED_PREFIXES = [
  "http.",
  "url.",
  "net.",
  "network.",
  "client.",
  "server.",
  "db.",
  "user_agent.",
  "tls.",
  "dns.",
  // fs spans: a library update or a hook adding `file.path` must not export a path
  "file.",
];

/**
 * Keys of the guarded families that carry no personal data: method, route, status, system.
 * Not the request path (`http.route` names the route; a 404 path is any text a caller sends),
 * nor the server's address and port (on a server span they come from the caller's Host header).
 */
const ALLOWED_KEYS = new Set([
  "http.request.method",
  "http.response.status_code",
  "http.route",
  "http.method",
  "http.status_code",
  "url.scheme",
  "network.protocol.name",
  "network.protocol.version",
  "db.system",
  "db.system.name",
  "db.operation.name",
  "db.collection.name",
]);

/** Kept on outgoing calls only, reduced to the host (see `sanitizeAttributes`). */
const URL_FULL = "url.full";
const SERVER_ADDRESS = "server.address";
/** Stands for a host given as an IP address: an address may point at a person's machine. */
export const IP_HOST = "(ip)";

const isGuarded = (key: string): boolean => GUARDED_PREFIXES.some((p) => key.startsWith(p));

export function urlWithoutQuery(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    // Not an absolute URL: cut at the first `?` or `#`
    return value.split(/[?#]/, 1)[0] ?? "";
  }
}

/** A host name as is; an IPv4 or IPv6 address (bracketed in URLs) as IP_HOST. */
export function hostOf(hostname: string): string {
  return isIP(hostname.replace(/^\[|\]$/g, "")) === 0 ? hostname : IP_HOST;
}

/** Scheme and host name only (no port, no path), for a URL this server calls. */
export function originOf(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${hostOf(url.hostname)}`;
  } catch {
    return "";
  }
}

/**
 * An outgoing call (a CLIENT span) goes to a URL a user may have chosen: an article to read, a
 * feed to add. Its path, port and query can name a person or carry a token, so only the host
 * name is kept. Other spans keep neither: their host is the caller's Host header.
 */
export function sanitizeAttributes(attributes: Attributes, outgoing = false): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (outgoing && key === URL_FULL && typeof value === "string") {
      out[key] = originOf(value);
    } else if (outgoing && key === SERVER_ADDRESS && typeof value === "string") {
      out[key] = hostOf(value);
    } else if (!isGuarded(key) || ALLOWED_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

/** Longest error message that may be kept as is. */
const MAX_SAFE_MESSAGE_LENGTH = 120;
/**
 * Messages that quote values: an email, quotes or backticks (Prisma, ClickHouse), JSON, several
 * lines (Prisma's "Invalid `prisma.x.create()` invocation" block), a URL or a query string
 * (`://`, `?`, `=`).
 */
const QUOTING = /[@"'`{\n\r?=]|:\/\//;
/** An IPv4 address, or an IPv6 one (three or more hex groups joined by colons). */
const IP_ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,}/i;
/**
 * A dotted name such as `cluster0.abcd.mongodb.net` or a feed's host (`getaddrinfo ENOTFOUND
 * ...`): infrastructure or a user's choice. Also catches `prisma.user.create`, which is fine.
 */
const HOST_NAME = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i;

/** The message when it is short and quotes nothing, else only the error class. */
export function safeMessage(message: string, errorType: string): string {
  const keep =
    message.length <= MAX_SAFE_MESSAGE_LENGTH &&
    !QUOTING.test(message) &&
    !IP_ADDRESS.test(message) &&
    !HOST_NAME.test(message);
  return keep ? message : `${errorType || "Error"} (message removed)`;
}

/** Only the call sites of a stack: its first lines repeat the message. */
export function stackFrames(stack: string): string {
  return stack
    .split("\n")
    .filter((line) => line.trimStart().startsWith("at "))
    .join("\n");
}

const EXCEPTION_TYPE = "exception.type";
const EXCEPTION_MESSAGE = "exception.message";
const EXCEPTION_STACK = "exception.stacktrace";

function sanitizeEvent(event: TimedEvent): TimedEvent {
  if (!event.attributes) return event;
  const attributes = sanitizeAttributes(event.attributes);
  const type = String(event.attributes[EXCEPTION_TYPE] ?? "");
  const message = event.attributes[EXCEPTION_MESSAGE];
  if (typeof message === "string") attributes[EXCEPTION_MESSAGE] = safeMessage(message, type);
  const stack = event.attributes[EXCEPTION_STACK];
  if (typeof stack === "string") attributes[EXCEPTION_STACK] = stackFrames(stack);
  return { ...event, attributes };
}

const PRISMA_SPAN_PREFIX = "prisma:";
/** How many Prisma-only traces are remembered; a trace ends within seconds, so this is plenty. */
export const MAX_DROPPED_TRACES = 1000;

/**
 * Drops whole traces that start with a Prisma span (startup, cron and other queries outside a
 * request): a trace each, with 5-8 spans, and nothing to tie them to. Spans of a request keep
 * their Prisma children. A root span starts before its children, so `onStart` sees it first.
 */
export class PrismaRootTraceFilter implements SpanProcessor {
  private readonly dropped = new Set<string>();

  constructor(private readonly inner: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    if (span.parentSpanContext === undefined && span.name.startsWith(PRISMA_SPAN_PREFIX)) {
      this.remember(span.spanContext().traceId);
    }
    this.inner.onStart(span, parentContext);
  }

  onEnding(span: Span): void {
    if (this.dropped.has(span.spanContext().traceId)) return;
    this.inner.onEnding?.(span);
  }

  onEnd(span: ReadableSpan): void {
    if (this.dropped.has(span.spanContext().traceId)) return;
    this.inner.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  shutdown(): Promise<void> {
    this.dropped.clear();
    return this.inner.shutdown();
  }

  private remember(traceId: string): void {
    this.dropped.add(traceId);
    // A Set iterates in insertion order: the first entry is the oldest
    if (this.dropped.size <= MAX_DROPPED_TRACES) return;
    const oldest = this.dropped.values().next().value;
    if (oldest !== undefined) this.dropped.delete(oldest);
  }
}

/**
 * Keeps an fs span only when `fsEndHook` labelled it with an area and it is not an existence
 * check (fs-filter.ts); every other fs span is dropped, so a file path or a missing file's name
 * never leaves. fs spans have no children (the library runs the call with tracing suppressed),
 * so a dropped one leaves no orphans. Other spans pass untouched.
 * Deliberately not an allow-list of `open`: any other request-time file work in `public/`
 * (a `readFile`, a write) is the app's own and should show; only probes are noise.
 */
export function isExportedFsSpan(span: ReadableSpan): boolean {
  if (span.instrumentationScope.name !== FS_SCOPE) return true;
  if (!span.name.startsWith(FS_SPAN_PREFIX)) return false;
  return (
    span.attributes[FS_AREA_ATTRIBUTE] === FS_AREA_STATIC &&
    !isFsProbe(span.name.slice(FS_SPAN_PREFIX.length))
  );
}

export class FsSpanFilter implements SpanProcessor {
  constructor(private readonly inner: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    this.inner.onStart(span, parentContext);
  }

  onEnding(span: Span): void {
    if (isExportedFsSpan(span)) this.inner.onEnding?.(span);
  }

  onEnd(span: ReadableSpan): void {
    if (isExportedFsSpan(span)) this.inner.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

/**
 * A copy that reads like the span (methods, getters) with cleaned attributes, events, links and
 * status. `Object.create` keeps the span as the prototype, so the exporter still finds
 * `spanContext()`, `resource` and the rest; TypeScript types its result as `any`, hence the cast.
 */
export function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  const status = span.status.message
    ? { ...span.status, message: safeMessage(span.status.message, "Error") }
    : span.status;
  const links = span.links.map((link) =>
    link.attributes ? { ...link, attributes: sanitizeAttributes(link.attributes) } : link,
  );
  return Object.create(span, {
    links: { value: links, enumerable: true },
    attributes: {
      value: sanitizeAttributes(span.attributes, span.kind === SpanKind.CLIENT),
      enumerable: true,
    },
    events: { value: span.events.map(sanitizeEvent), enumerable: true },
    status: { value: status, enumerable: true },
  }) as ReadableSpan;
}

export class SanitizingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    this.inner.export(spans.map(sanitizeSpan), done);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}

/**
 * Fields of the pino request serializer (`app.ts`) that identify the caller or are free text
 * the caller sends (`version` is the Accept-Version header).
 */
const LOG_DROPPED_KEYS = new Set([
  "clientIp",
  "remoteAddress",
  "remotePort",
  "forwardedShape",
  "headers",
  "host",
  "version",
]);

type LogValue = AttributeValue | LogObject | LogValue[] | null | undefined;
type LogObject = { [key: string]: LogValue };

const isObject = (value: unknown): value is LogObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A pino `err` field: `{ type, message, stack }` plus own properties of the error. */
function sanitizeError(err: LogObject): LogObject {
  const type = typeof err.type === "string" ? err.type : "Error";
  const out: LogObject = { type };
  if (typeof err.code === "string") out.code = err.code;
  if (typeof err.statusCode === "number") out.statusCode = err.statusCode;
  if (typeof err.message === "string") out.message = safeMessage(err.message, type);
  if (typeof err.stack === "string") out.stack = stackFrames(err.stack);
  return out;
}

/** Fields the code logs an error message under as a plain string (`err: error.message` etc.). */
const LOG_MESSAGE_KEYS = new Set(["err", "error", "errMsg", "msg", "message", EXCEPTION_MESSAGE]);
const LOG_STACK_KEYS = new Set(["stack", EXCEPTION_STACK]);
/** Sibling fields that name the error class, for the "(message removed)" text. */
const LOG_TYPE_KEYS = ["errName", "type", EXCEPTION_TYPE];
/** Any absolute http(s) URL, whatever the field (`link`, `source`, ...): a feed or an article. */
const ABSOLUTE_HTTP_URL = /^https?:\/\//i;
const SERVER_PATH = /^\//;

function errorTypeOf(parent: LogObject): string {
  for (const key of LOG_TYPE_KEYS) {
    const value = parent[key];
    if (typeof value === "string") return value;
  }
  return "Error";
}

function sanitizeLogString(key: string, value: string, parent: LogObject): string {
  if (LOG_MESSAGE_KEYS.has(key)) return safeMessage(value, errorTypeOf(parent));
  if (LOG_STACK_KEYS.has(key)) return stackFrames(value);
  // A URL the server fetches (a user's feed or article): only scheme and host, as in spans
  if (ABSOLUTE_HTTP_URL.test(value)) return originOf(value);
  // `url` is otherwise this API's own path (request line, error handler): path without query.
  // Anything else under that name is not a path and goes
  if (key === "url") return SERVER_PATH.test(value) ? urlWithoutQuery(value) : "";
  // Any other field: addresses quoted in the text go, whatever the field is called
  return withoutAddresses(value);
}

function sanitizeLogValue(key: string, value: LogValue, parent: LogObject): LogValue {
  if (typeof value === "string") return sanitizeLogString(key, value, parent);
  if ((key === "err" || key === "error") && isObject(value)) return sanitizeError(value);
  // Items keep the field's name and siblings: `err: ["…"]` is still a message
  if (Array.isArray(value)) return value.map((item) => sanitizeLogValue(key, item, parent));
  if (!isObject(value)) return value;
  const out: LogObject = {};
  for (const [k, v] of Object.entries(value)) {
    if (!LOG_DROPPED_KEYS.has(k)) out[k] = sanitizeLogValue(k, v, value);
  }
  return out;
}

export function sanitizeLogAttributes(attributes: Attributes): Attributes {
  return sanitizeLogValue("", attributes as LogObject, {}) as Attributes;
}

/**
 * `log.error(err)` without a message makes the error message the body. The pino
 * instrumentation hands pino's `err` to the SDK as the record's exception, which becomes the
 * flat `exception.type` / `exception.message` / `exception.stacktrace` attributes.
 */
function sanitizeBody(record: ReadableLogRecord): ReadableLogRecord["body"] {
  if (typeof record.body !== "string") return record.body;
  const message = record.attributes[EXCEPTION_MESSAGE];
  if (record.body !== message) return withoutAddresses(record.body);
  const type = record.attributes[EXCEPTION_TYPE];
  return safeMessage(record.body, typeof type === "string" ? type : "Error");
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/gi;
const IPV4_IN_TEXT = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
/** A run of text between separators; it holds an email when it has `@domain.tld`. */
const TEXT_TOKEN = /[^\s"'<>()[\]]+/g;
const EMAIL_DOMAIN = /@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
/** A run of hex digits and colons: where an IPv6 address can be. */
const HEX_COLON_RUN = /[0-9a-f:]+/gi;
const WORD_CHAR = /\w/;
/** The longest text form of an IPv6 address (without a zone or an embedded IPv4). */
const MAX_IPV6_LENGTH = 39;
const MIN_IPV6_LENGTH = 2;
/** Longer log strings are cut before the scan: telemetry needs the start, not the whole text. */
export const MAX_LOG_TEXT = 2048;
export const EMAIL_TEXT = "(email)";

const colonsIn = (text: string): number => text.split(":").length - 1;
const isBoundary = (char: string | undefined): boolean => !char || !WORD_CHAR.test(char);

/**
 * Replaces each IPv6 address inside a hex-and-colon run. `isIP` decides, so a clock time
 * (12:30:45) or a MAC address stays; an address next to a colon (`::1: refused`,
 * `peer:2001:db8::1`) is still found; `Foo::bar` is a word, not `::ba`. An address starts at the
 * run's start or at a colon, so the scan is bounded by the address length.
 */
function withoutIpv6In(run: string, before: string | undefined, after: string | undefined): string {
  let out = "";
  let i = 0;
  while (i < run.length) {
    let end = 0;
    if (i === 0 || run[i] === ":" || run[i - 1] === ":") {
      const previous = i === 0 ? before : run[i - 1];
      for (let j = Math.min(run.length, i + MAX_IPV6_LENGTH); j >= i + MIN_IPV6_LENGTH; j -= 1) {
        const next = j === run.length ? after : run[j];
        if (isIP(run.slice(i, j)) === 6 && isBoundary(previous) && isBoundary(next)) {
          end = j;
          break;
        }
      }
    }
    if (end > 0) {
      out += IP_HOST;
      i = end;
    } else {
      out += run[i];
      i += 1;
    }
  }
  return out;
}

/**
 * Log bodies are fixed texts of the code, and log fields are mostly ids and counts, but some
 * quote an address ("Server listening at http://10.0.0.5:10000", "connect ECONNREFUSED ::1"):
 * a URL keeps scheme and host, an IP address or an email address is replaced. Every pattern
 * here scans in linear time: the text may come from a caller.
 */
function withoutAddresses(text: string): string {
  return text
    .slice(0, MAX_LOG_TEXT)
    .replace(URL_IN_TEXT, (url) => originOf(url))
    .replace(TEXT_TOKEN, (token) => (EMAIL_DOMAIN.test(token) ? EMAIL_TEXT : token))
    .replace(IPV4_IN_TEXT, IP_HOST)
    .replace(HEX_COLON_RUN, (run, offset: number, whole: string) =>
      colonsIn(run) < 2 ? run : withoutIpv6In(run, whole[offset - 1], whole[offset + run.length]),
    );
}

/** A copy with the record as its prototype, the same way as `sanitizeSpan`. */
export function sanitizeLogRecord(record: ReadableLogRecord): ReadableLogRecord {
  return Object.create(record, {
    attributes: { value: sanitizeLogAttributes(record.attributes), enumerable: true },
    body: { value: sanitizeBody(record), enumerable: true },
  }) as ReadableLogRecord;
}

export class SanitizingLogRecordExporter implements LogRecordExporter {
  constructor(private readonly inner: LogRecordExporter) {}

  export(records: ReadableLogRecord[], done: (result: ExportResult) => void): void {
    this.inner.export(records.map(sanitizeLogRecord), done);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
