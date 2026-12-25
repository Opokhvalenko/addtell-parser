import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeHtml } from "../../../../utils/escape-html.js";

function loadTemplate(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const distTpl = resolve(here, "../templates/create-lineitem.html");
  if (existsSync(distTpl)) return readFileSync(distTpl, "utf8");
  const srcTpl = resolve(process.cwd(), "src/modules/adserver/ssr/templates/create-lineitem.html");
  if (existsSync(srcTpl)) return readFileSync(srcTpl, "utf8");
  // A missing template is a broken build: fail at start instead of serving an empty page
  throw new Error(`create-lineitem template not found (looked in ${distTpl} and ${srcTpl})`);
}

const BASE_HTML = loadTemplate();

const BYTES_PER_KB = 1024;

/** `auto` follows the system setting; the site passes its own theme so the first paint matches. */
export type FormTheme = "light" | "dark" | "auto";

/** Only the exact strings "light" and "dark" count; anything else (array, other case, junk) is auto. */
export function formThemeFrom(value: unknown): FormTheme {
  if (value === "light" || value === "dark") return value;
  return "auto";
}

/**
 * `maxImageBytes`: the server's upload limit, shown in the form and checked before sending.
 * `maxCpm`, `frequencyWindowHours`: the schema ceiling and the cap window, shown as hints.
 * `adLimit`: how many ads this form can create per account, named in the 409 message.
 */
export function renderCreateLineItem(opts: {
  user?: { email?: string };
  maxImageBytes: number;
  maxCpm: number;
  frequencyWindowHours: number;
  adLimit: number;
  theme?: FormTheme;
  /** The response's CSP nonce (`reply.cspNonce`): without it the page's script does not run. */
  nonce: string;
}): string {
  const maxBytes = Math.floor(opts.maxImageBytes);
  const values: ReadonlyArray<readonly [string, string]> = [
    ["%%THEME%%", formThemeFrom(opts.theme)],
    ["%%MAX_CPM%%", String(opts.maxCpm)],
    ["%%FREQUENCY_WINDOW_HOURS%%", String(Math.floor(opts.frequencyWindowHours))],
    ["%%AD_LIMIT%%", String(Math.floor(opts.adLimit))],
    ["%%MAX_IMAGE_BYTES%%", String(maxBytes)],
    ["%%MAX_IMAGE_KB%%", String(Math.floor(maxBytes / BYTES_PER_KB))],
    // Base64 only (no quotes or "<"), and before the e-mail like every value of the server
    ["%%NONCE%%", opts.nonce],
    // Last, so no later replacement runs over user text; the template keeps it in an attribute
    ["%%USER_EMAIL%%", escapeHtml(opts.user?.email ?? "")],
  ];
  // A function replacer: "$&" or "$`" in an e-mail is inserted as is, never expanded
  return values.reduce((html, [token, value]) => html.replaceAll(token, () => value), BASE_HTML);
}
