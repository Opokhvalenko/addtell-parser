import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function loadTemplate(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const distTpl = resolve(here, "../templates/create-lineitem.html");
  if (existsSync(distTpl)) return readFileSync(distTpl, "utf8");
  const srcTpl = resolve(process.cwd(), "src/modules/adserver/ssr/templates/create-lineitem.html");
  if (existsSync(srcTpl)) return readFileSync(srcTpl, "utf8");
  return `<!doctype html>
<meta charset="utf-8">
<title>Create line item</title>
<h1>Create Line Item</h1>
<p>User: %%USER_EMAIL%%</p>`;
}

const BASE_HTML = loadTemplate();

const BYTES_PER_KB = 1024;

/** `maxImageBytes`: the server's upload limit, shown in the form and checked before sending. */
export function renderCreateLineItem(opts: {
  user?: { email?: string };
  maxImageBytes: number;
}): string {
  const email = opts.user?.email ?? "";
  const maxBytes = Math.floor(opts.maxImageBytes);
  return BASE_HTML.replaceAll("%%USER_EMAIL%%", escapeHtml(email))
    .replaceAll("%%MAX_IMAGE_BYTES%%", String(maxBytes))
    .replaceAll("%%MAX_IMAGE_KB%%", String(Math.floor(maxBytes / BYTES_PER_KB)));
}
