import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectExtras, renderIdempotent } from "../../src/index.js";
import * as example from "../fixtures/example.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const readme = readFileSync(path.resolve(here, "../../README.md"), "utf8");
const fixture = readFileSync(path.resolve(here, "../fixtures/example.ts"), "utf8");
const section = readme.slice(readme.indexOf("## Example"), readme.indexOf("## Install"));

/** The fixture as the README prints it: no leading comment, package import path. */
const code = fixture
  .split("\n")
  .filter((line) => !line.startsWith("//"))
  .join("\n")
  .replace('"../../src/index.js"', '"drizzle-pg-extras"')
  .trim();

/** The generated SQL without the header line that carries the package version. */
const sql = renderIdempotent(collectExtras({ ...example })).split("\n").slice(1).join("\n").trimEnd();

describe("README first example", () => {
  it("prints the schema exactly as tests/fixtures/example.ts has it", () => {
    expect(section.length).toBeGreaterThan(0);
    expect(section).toContain("```ts\n" + code + "\n```");
  });

  it("prints the SQL that schema generates", () => {
    expect(section).toContain("```sql\n" + sql + "\n```");
  });
});
