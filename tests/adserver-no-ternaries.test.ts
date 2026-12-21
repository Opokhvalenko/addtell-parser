import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** The ad server's business logic: decisions there are written as `if`, not as `a ? b : c`. */
const ADSERVER_DIR = fileURLToPath(new URL("../src/modules/adserver/", import.meta.url));
/** Today the folder holds about 20 source files; fewer than this means the walk broke. */
const MIN_SOURCE_FILES = 10;

/** Line and source text of every conditional (`a ? b : c`) expression in one file. */
function findTernaries(text: string, fileName: string): Array<{ line: number; code: string }> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: Array<{ line: number; code: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isConditionalExpression(node)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      found.push({ line: line + 1, code: node.getText(source) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const SOURCE_FILE = /\.[cm]?tsx?$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** Every TypeScript source file under the folder, as paths relative to it; declarations skipped. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => SOURCE_FILE.test(path) && !DECLARATION_FILE.test(path))
    .sort();
}

describe("findTernaries", () => {
  test("finds a plain and a nested conditional expression with their lines", () => {
    const text = "const a = x ? 1 : 2;\n\nconst b = y\n  ? 3\n  : z ? 4 : 5;\n";
    assert.deepEqual(
      findTernaries(text, "sample.ts").map((found) => found.line),
      [1, 3, 5],
    );
  });

  test("finds ternaries inside a template literal, a class field and a default parameter", () => {
    const text = [
      `const s = \`\${a ? 'x' : 'y'}\`;`,
      "class C { f = a ? 1 : 2; }",
      "function g(p = a ? 1 : 2) { return p; }",
    ].join("\n");
    assert.deepEqual(
      findTernaries(text, "sample.ts").map((found) => found.line),
      [1, 2, 3],
    );
  });

  test("optional chaining, nullish coalescing, optional params and conditional types are not ternaries", () => {
    const text = [
      "type Unwrap<T> = T extends Promise<infer U> ? U : T;",
      "function f(value?: string, list?: string[]) {",
      "  return value?.trim() ?? list?.[0] ?? null;",
      "}",
      "const g = { h: 1 } satisfies { h?: number };",
    ].join("\n");
    assert.deepEqual(findTernaries(text, "sample.ts"), []);
  });
});

describe("ad server business logic", () => {
  const files = sourceFiles(ADSERVER_DIR);

  test("the scan really walks the folder", () => {
    assert.ok(
      files.length > MIN_SOURCE_FILES,
      `expected more than ${MIN_SOURCE_FILES} files, got ${files.length}`,
    );
    assert.ok(files.includes("routes.ts"));
    assert.ok(
      files.some((path) => path.includes("pipeline")),
      "nested folders are scanned",
    );
  });

  test("has no ternary expressions", () => {
    const offenders = files.flatMap((path) =>
      findTernaries(readFileSync(`${ADSERVER_DIR}${path}`, "utf8"), path).map(
        (found) => `${path}:${found.line}: ${found.code}`,
      ),
    );
    assert.deepEqual(offenders, [], "write these decisions as if / early return");
  });
});
