import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchesFilter, type CatalogClient, type CatalogFunction, type CatalogTrigger } from "../../src/catalog.js";
import { loadProject } from "../../src/load.js";
import { camelCase, pull, stringLiteral, whenClause } from "../../src/pull.js";
import { snapshotExtras } from "../../src/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.tmp");
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/index.ts");

const USERS = `import { pgTable, text } from "drizzle-orm/pg-core";
export const users = pgTable("users", { email: text("email").notNull() });
`;

describe("source written by pull", () => {
  it("round-trips strings through the literal it writes", () => {
    for (const text of ["plain", "it's \"quoted\"", "a\\b", "line\nline", "`tick` ${x}\n\\d+\r\nend", "\u2028\n\t"]) {
      expect(new Function(`return ${stringLiteral(text)}`)()).toBe(text);
    }
    expect(stringLiteral("a\nb")).toBe("`a\nb`");
  });

  it("turns database names into export names", () => {
    expect(camelCase("set_updated_at")).toBe("setUpdatedAt");
    expect(camelCase("BKA_JE_guard")).toBe("bkaJeGuard");
    expect(camelCase("2fa-check")).toBe("_2faCheck");
    expect(camelCase("été")).not.toBe("");
    expect(camelCase("--")).toBe("extra");
  });

  it("reads WHEN out of a trigger definition", () => {
    const definition = (when: string, args = "") =>
      `CREATE TRIGGER t BEFORE UPDATE ON public.users FOR EACH ROW${when} EXECUTE FUNCTION f(${args})`;
    expect(whenClause(definition(""))).toBeNull();
    expect(whenClause(definition(" WHEN ((old.* IS DISTINCT FROM new.*))"))).toBe("(old.* IS DISTINCT FROM new.*)");
    expect(whenClause(definition(" WHEN ((new.a = ')'::text) AND (new.\"b)\" = 'it''s ('::text))"))).toBe(
      "(new.a = ')'::text) AND (new.\"b)\" = 'it''s ('::text)",
    );
    expect(whenClause(definition(" WHEN ((new.a > 1))", "') EXECUTE FUNCTION g('"))).toBe("(new.a > 1)");
    expect(whenClause(definition("", "' FOR EACH ROW WHEN (x)'"))).toBeNull();
  });

  it("matches schemaFilter the way drizzle-kit does", () => {
    expect(matchesFilter("public", ["public"])).toBe(true);
    expect(matchesFilter("publication", ["public"])).toBe(false);
    expect(matchesFilter("tenant_1", ["tenant_*"])).toBe(true);
    expect(matchesFilter("a.b", ["a?b"])).toBe(false);
    expect(matchesFilter("audit", ["!audit"])).toBe(false);
    expect(matchesFilter("public", ["!audit"])).toBe(true);
    expect(matchesFilter("tenant_old", ["tenant_*", "!tenant_old"])).toBe(false);
  });
});

describe("pull with a catalog", () => {
  let dir: string;

  beforeEach(() => {
    mkdirSync(root, { recursive: true });
    dir = mkdtempSync(path.join(root, "pull-unit-"));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", type: "module" }));
    const pkg = path.join(dir, "node_modules/drizzle-pg-extras");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "drizzle-pg-extras", type: "module", exports: "./index.ts" }));
    writeFileSync(path.join(pkg, "index.ts"), `export * from ${JSON.stringify(source)};\n`);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(files: Record<string, string>, schema: string | string[] = "./schema"): void {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), content);
    }
    writeFileSync(path.join(dir, "drizzle.config.ts"), `export default ${JSON.stringify({ dialect: "postgresql", schema, out: "./drizzle" })};\n`);
  }

  it("keeps nothing when the file it wrote does not load", async () => {
    write({ "schema/users.ts": USERS });
    // Stands in for whatever stops the new file from loading.
    writeFileSync(path.join(dir, "node_modules/drizzle-pg-extras/index.ts"), 'throw new Error("broken install");\n');
    await expect(pull({ cwd: dir, client: catalog({ functions: [fn("touch")] }) })).rejects.toThrow(
      /did not load, so nothing was kept: .*broken install/,
    );
    expect(existsSync(path.join(dir, "schema/pg-extras.ts"))).toBe(false);
    expect(existsSync(path.join(dir, "drizzle"))).toBe(false);
  });

  it("numbers names that are taken or reserved", async () => {
    write({ "schema/users.ts": USERS });
    const result = await pull({
      cwd: dir,
      client: catalog({
        functions: [fn("delete"), { ...fn("delete"), argTypes: ["integer"], argNames: ["a"], argDefaults: [null] }, fn("users")],
        triggers: [trigger("users")],
      }),
    });
    const text = readFileSync(result.file!, "utf8");
    for (const name of ["deleteFn", "deleteFn2", "usersFn"]) expect(text).toContain(`export const ${name} = `);
    expect(text).toContain('import { users } from "./users"');
    expect(result).toMatchObject({ functions: 3, triggers: 1, skipped: [], pending: 0 });
  });

  it("carries ENABLE ALWAYS, ENABLE REPLICA, and DISABLE", async () => {
    write({ "schema/users.ts": USERS });
    const triggers = (["O", "D", "A", "R"] as const).map((enabled) => ({ ...trigger(`t_${enabled}`), enabled }));
    const result = await pull({ cwd: dir, client: catalog({ functions: [fn("touch")], triggers }) });
    const { extras } = await loadProject(dir);
    expect(snapshotExtras(extras).triggers.map((item) => [item.name, item.enabled])).toEqual([
      ["t_A", "always"],
      ["t_D", false],
      ["t_O", true],
      ["t_R", "replica"],
    ]);
    expect(readFileSync(result.file!, "utf8")).not.toContain("enabled: true");
  });

  it("resolves tsconfig paths in schema files", async () => {
    write({
      "src/schema.ts": `import { TABLE } from "@/names";
import { pgTable, text } from "drizzle-orm/pg-core";
export const users = pgTable(TABLE, { email: text("email") });
`,
      "src/names.ts": 'export const TABLE = "members";\n',
      "tsconfig.json": '{\n  // comments are allowed here\n  "extends": "./tsconfig.base.json",\n}\n',
      "tsconfig.base.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n',
    }, "./src/schema.ts");
    const { extras } = await loadProject(dir);
    expect(snapshotExtras(extras).inventory.tables.map((table) => table.name)).toEqual(["members"]);
  });

  it("reads a trigger once when an index file re-exports it, and still rejects two that differ", async () => {
    const extras = (body: string) => `import { pgFunction, pgTrigger } from "drizzle-pg-extras";
import { users } from "./users";
export const touch = pgFunction("touch", { returns: "trigger", body: "BEGIN RETURN NEW; END;" });
export const usersTouch = pgTrigger("users_touch", { table: users, timing: ${JSON.stringify(body)}, events: ["update"], function: touch });
`;
    write({ "schema/users.ts": USERS, "schema/extras.ts": extras("before"), "schema/index.ts": 'export * from "./users";\nexport * from "./extras";\n' });
    const { extras: loaded } = await loadProject(dir);
    expect(snapshotExtras(loaded).triggers.map((item) => item.name)).toEqual(["users_touch"]);

    write({ "schema/again.ts": extras("after") });
    const { extras: conflicting } = await loadProject(dir);
    expect(() => snapshotExtras(conflicting)).toThrow(/users_touch.*declared more than once.*different definitions/s);
  });

  it("comments on a column of a table declared in another schema file", async () => {
    write({
      "schema/users.ts": USERS,
      "schema/comments.ts": `import { commentOn } from "drizzle-pg-extras";
import { users } from "./users";
export const note = commentOn(users.email, "Login");
`,
    });
    const { extras } = await loadProject(dir);
    expect(snapshotExtras(extras).comments).toEqual([
      expect.objectContaining({ kind: "column", relation: "users", column: "email", text: "Login" }),
    ]);
  });
});

function fn(name: string): CatalogFunction {
  return {
    schema: "public",
    name,
    label: `public.${name}()`,
    kind: "f",
    language: "plpgsql",
    volatility: "v",
    definer: false,
    strict: false,
    leakproof: false,
    parallel: "u",
    cost: 100,
    rows: 0,
    returnsSet: false,
    source: "\nBEGIN RETURN NEW; END;\n",
    sqlBody: false,
    support: false,
    config: null,
    argModes: null,
    argNames: null,
    argTypes: [],
    argDefaults: [],
    returns: "trigger",
    comment: null,
  };
}

/** `BEFORE UPDATE ... FOR EACH ROW` on users, calling touch(). */
function trigger(name: string): CatalogTrigger {
  return {
    schema: "public",
    table: "users",
    relkind: "r",
    name,
    type: 1 + 2 + 16,
    enabled: "O",
    columns: [],
    definition: `CREATE TRIGGER ${name} BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.touch()`,
    functionSchema: "public",
    functionName: "touch",
    argsHex: "",
    constraint: false,
    deferrable: false,
    initiallyDeferred: false,
    fromSchema: null,
    fromTable: null,
    oldTable: null,
    newTable: null,
    comment: null,
  };
}

function catalog(parts: { functions?: CatalogFunction[]; triggers?: CatalogTrigger[] }): CatalogClient {
  return {
    query: async (text) => {
      if (!text.startsWith("SELECT coalesce(json_agg")) return [];
      const data = text.includes("SELECT n.nspname AS name FROM pg_namespace")
        ? [{ name: "public" }]
        : text.includes('AS "argDefaults"')
          ? (parts.functions ?? [])
          : text.includes('AS "argsHex"')
            ? (parts.triggers ?? [])
            : [];
      return [{ data: JSON.stringify(data) }];
    },
    end: async () => {},
  };
}
