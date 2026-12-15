import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectExtras, renderIdempotent } from "../../src/index.js";
import * as recipes from "../fixtures/recipes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const readme = readFileSync(path.resolve(here, "../../README.md"), "utf8");
const fixture = readFileSync(path.resolve(here, "../fixtures/recipes.ts"), "utf8");
const section = readme.slice(readme.indexOf("## Recipes"), readme.indexOf("## What gets written"));

const blocks = [...fixture.matchAll(/\/\/ recipe: ([\w-]+)\n([\s\S]*?)\/\/ end\n/g)].map(([, name, body]) => ({
  name: name!,
  code: body!.replace('"../../src/index.js"', '"drizzle-pg-extras"').trimEnd(),
  exports: [...body!.matchAll(/export const (\w+)/g)].map(([, id]) => id!),
}));

/** The SQL for one recipe's exports, without the header line that carries the package version. */
function recipeSql(exports: string[]): string {
  const subset = Object.fromEntries(exports.map((id) => [id, (recipes as Record<string, unknown>)[id]]));
  return renderIdempotent(collectExtras(subset)).split("\n").slice(1).join("\n").trimEnd();
}

describe("README recipes", () => {
  it("has a Recipes section and the fixture has every recipe", () => {
    expect(section.length).toBeGreaterThan(0);
    expect(blocks.map((block) => block.name)).toEqual(["imports", "updated-at", "audit-log", "soft-delete", "comments", "extension"]);
  });

  for (const block of blocks) {
    it(`prints the ${block.name} code exactly as tests/fixtures/recipes.ts has it`, () => {
      expect(section).toContain("```ts\n" + block.code + "\n```");
    });

    if (block.exports.length === 0) continue;
    it(`prints the SQL that the ${block.name} recipe generates`, () => {
      expect(section).toContain("```sql\n" + recipeSql(block.exports) + "\n```");
    });
  }
});
