import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli.js";
import { pull } from "../../src/pull.js";
import { loadProject } from "../../src/load.js";
import { renderIdempotent, splitMigrationSql } from "../../src/index.js";
import { KIT_BIN as kit, migrationTags } from "../kit-version.js";

const url = process.env.POSTGRES_URL;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const root = path.join(repo, ".tmp");
const source = path.join(repo, "src/index.ts");

const TABLES = `import { sql } from "drizzle-orm";
import { boolean, integer, numeric, pgEnum, pgTable, pgView, serial, text, timestamp } from "drizzle-orm/pg-core";

export const role = pgEnum("user_role", ["admin", "member"]);
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
  "display-name": text("display_name"),
  role: role("role").notNull().default("member"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
export const ledger = pgTable("ledger", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id),
  amount: numeric("amount").notNull(),
  posted: boolean("posted").notNull().default(false),
});
export const activeUsers = pgView("active_users", { id: integer("id"), email: text("email") }).as(sql\`select id, email from users\`);
`;

/** What a project that wrote its own SQL tends to have, plus the shapes that are easy to get wrong. */
const HAND_WRITTEN = [
  `CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  -- a backslash \\ a backtick \` and a \${placeholder}
  RETURN NEW;
END;
$$`,
  `CREATE TRIGGER users_set_updated_at BEFORE UPDATE OF email, role ON users FOR EACH ROW
     WHEN (OLD.email IS DISTINCT FROM NEW.email AND NEW.email <> ') EXECUTE FUNCTION ')
     EXECUTE FUNCTION set_updated_at()`,
  `COMMENT ON FUNCTION set_updated_at() IS 'Keeps updated_at current'`,
  `COMMENT ON TRIGGER users_set_updated_at ON users IS 'Only when the email changes'`,
  `CREATE FUNCTION "class"(a integer, b text DEFAULT 'x, y', flag boolean DEFAULT true) RETURNS text
     LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER SET search_path = '' AS 'select b || a::text'`,
  `CREATE FUNCTION "class"(a uuid) RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = public, "$user", "Odd Name" AS 'select a'`,
  `CREATE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF TG_ARGV[0] = ''x'' THEN RAISE NOTICE ''%'', TG_ARGV[1]; END IF; RETURN NULL; END;'`,
  `CREATE TRIGGER audit AFTER INSERT OR DELETE OR UPDATE ON ledger FOR EACH ROW EXECUTE FUNCTION audit('x', 'it''s, "ok"')`,
  `CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON ledger FROM users DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit()`,
  `CREATE TRIGGER ledger_batch AFTER UPDATE ON ledger REFERENCING OLD TABLE AS before_rows NEW TABLE AS after_rows FOR EACH STATEMENT EXECUTE FUNCTION audit()`,
  `CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ledger FOR EACH STATEMENT EXECUTE FUNCTION audit()`,
  `ALTER TABLE ledger DISABLE TRIGGER no_truncate`,
  `CREATE TRIGGER active_users_insert INSTEAD OF INSERT ON active_users FOR EACH ROW EXECUTE FUNCTION audit()`,
  `COMMENT ON TABLE users IS 'People
who signed up'`,
  `COMMENT ON COLUMN users.display_name IS 'Shown in the app'`,
  `COMMENT ON TYPE user_role IS 'Account role'`,
  `COMMENT ON VIEW active_users IS 'Visible users'`,
  `CREATE TRIGGER always_on BEFORE INSERT ON ledger FOR EACH ROW EXECUTE FUNCTION audit()`,
  `ALTER TABLE ledger ENABLE ALWAYS TRIGGER always_on`,
  // Not importable, each for its own reason.
  `CREATE PROCEDURE tidy() LANGUAGE sql AS 'select 1'`,
  `CREATE FUNCTION as_table() RETURNS TABLE (id int) LANGUAGE sql AS 'select 1'`,
  `CREATE FUNCTION fast(a int) RETURNS int LANGUAGE sql PARALLEL SAFE COST 5 AS 'select a'`,
  `CREATE FUNCTION standard(a int) RETURNS int LANGUAGE sql RETURN a + 1`,
  `CREATE FUNCTION timed() RETURNS trigger LANGUAGE plpgsql SET statement_timeout = '5s' AS 'BEGIN RETURN NEW; END;'`,
  `CREATE TRIGGER ledger_timed BEFORE INSERT ON ledger FOR EACH ROW EXECUTE FUNCTION timed()`,
  `CREATE TABLE stray (id int)`,
  `COMMENT ON TABLE stray IS 'Not in the Drizzle schema'`,
  `COMMENT ON CONSTRAINT users_pkey ON users IS 'Key'`,
  `COMMENT ON COLUMN active_users.email IS 'Visible email'`,
  `CREATE EXTENSION pg_trgm`,
  `CREATE SCHEMA audit_log`,
  `CREATE FUNCTION audit_log.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END;'`,
];

describe.skipIf(!url)("pull", () => {
  let dir: string;
  let client: pg.Client;
  const cwd = process.cwd();
  const output: string[] = [];

  beforeEach(async () => {
    mkdirSync(root, { recursive: true });
    dir = mkdtempSync(path.join(root, "pull-"));
    client = new pg.Client({ connectionString: url });
    await client.connect();
    output.length = 0;
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" ")));
    }
  });

  afterEach(async () => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    await client.end();
  });

  it("imports what a hand-written project has, and leaves generate and drizzle-kit with nothing to do", async () => {
    await project({ "src/db/schema.ts": TABLES }, ["./src/db"]);
    await reset();
    for (const statement of HAND_WRITTEN) await client.query(statement);
    const before = await inventory();

    process.chdir(dir);
    expect(await run(["pull"]), output.join("\n")).toBe(0);

    const file = path.join(dir, "src/db/pg-extras.ts");
    const written = readFileSync(file, "utf8");
    expect(written).toContain('import { activeUsers, ledger, role, users } from "./schema";');
    expect(written).toContain("export const setUpdatedAt = withComment(pgFunction(");
    expect(written).toContain("export const usersSetUpdatedAt = withComment(pgTrigger(");
    expect(written).toContain('commentOn(users["display-name"], "Shown in the app")');
    expect(written).toContain("export const classFn = pgFunction(");
    expect(written).toContain("export const classFn2 = pgFunction(");
    // The function could not be imported, so its trigger names it instead.
    expect(written).toContain('function: { name: "timed" }');

    const text = output.join("\n");
    expect(text).toContain("Imported 4 functions, 8 triggers, and 6 comments");
    for (const line of [
      "function public.tidy(): procedures are not supported",
      "function public.as_table(): RETURNS TABLE is not supported",
      "function public.fast(a integer): it is PARALLEL SAFE, COST 5, which pgFunction() cannot declare",
      "function public.standard(a integer): its body is SQL-standard",
      "function public.timed(): it sets statement_timeout, which pgFunction() cannot declare",
      "comment on table public.stray: not exported from the Drizzle schema",
      "comment on constraint users_pkey on public.users: wrap its builder with withComment()",
      "comment on column public.active_users.email: comments on view columns are not imported",
      "extension pg_trgm",
      "audit_log (functions: 1, triggers: 0)",
    ]) {
      expect(text).toContain(line);
    }

    // The database was only read, and nothing is left to migrate.
    expect(await inventory()).toEqual(before);
    const tags = migrationTags(path.join(dir, "drizzle"));
    expect(await run(["check"]), output.join("\n")).toBe(0);
    expect(await run(["generate"])).toBe(0);
    const again = kitExec(["generate", "--name", "noop", "--config", "drizzle.config.ts"]);
    expect(again.stdout + again.stderr).toContain("No schema changes");
    expect(migrationTags(path.join(dir, "drizzle"))).toEqual(tags);

    // Running it again finds nothing new.
    expect(await run(["pull", "--file", "src/db/second.ts"])).toBe(0);
    expect(existsSync(path.join(dir, "src/db/second.ts"))).toBe(false);

    // The declarations rebuild the same objects: apply them over the originals and compare.
    const loaded = await loadProject(dir);
    for (const statement of splitMigrationSql(renderIdempotent(loaded.extras))) await client.query(statement);
    expect(await inventory()).toEqual(before);

    expect(typeErrors(file)).toEqual([]);

    // A later edit still produces an ordinary migration.
    writeFileSync(file, written.replace("NEW.updated_at = now();", "NEW.updated_at = clock_timestamp();"));
    expect(await run(["generate", "--name", "edit"])).toBe(0);
    expect(migrationTags(path.join(dir, "drizzle")).length).toBe(tags.length + 1);
  });

  it("keeps earlier declarations, and still reports the ones without a migration", async () => {
    await project(
      {
        "schema/users.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
export const users = pgTable("users", { email: text("email").notNull() });
`,
        "schema/extras.ts": `import { commentOn, pgFunction } from ${JSON.stringify(source)};
import { users } from "./users.js";
export const mine = pgFunction("mine", { returns: "integer", language: "sql", body: "select 1" });
export const note = commentOn(users.email, "Login");
`,
      },
      "./schema/*",
    );
    await reset();
    await client.query(`CREATE FUNCTION mine() RETURNS integer LANGUAGE sql AS 'select 1'`);
    await client.query(`CREATE FUNCTION theirs() RETURNS integer LANGUAGE sql AS 'select 2'`);
    process.chdir(dir);
    const result = await pull({ cwd: dir });
    expect(result).toMatchObject({ functions: 1, triggers: 0, comments: 0, alreadyDeclared: 1 });
    expect(result.pending).toBeGreaterThan(0);
    expect(readFileSync(result.file!, "utf8")).toContain('pgFunction("theirs"');
    expect(await run(["check"])).toBe(1);
    expect(output.join("\n")).not.toContain("theirs");
  });

  it("writes nothing when the config would not read the new file", async () => {
    await project({ "schema.ts": TABLES }, "./schema.ts");
    await reset();
    await client.query(HAND_WRITTEN[0]!);
    process.chdir(dir);
    expect(await run(["pull"])).toBe(1);
    expect(output.join("\n")).toContain('schema: ["./schema.ts","./pg-extras.ts"]');
    expect(existsSync(path.join(dir, "pg-extras.ts"))).toBe(false);
    expect(existsSync(path.join(dir, "drizzle/_pg-extras.json"))).toBe(false);

    writeConfig(["./schema.ts", "./pg-extras.ts"]);
    expect(await run(["pull"]), output.join("\n")).toBe(0);
    expect(await run(["check"])).toBe(0);
    expect(await run(["pull"])).toBe(1);
    expect(output.join("\n")).toContain("pg-extras.ts already exists");
  });

  it("reads the schemas in schemaFilter", async () => {
    await project({ "schema/tables.ts": TABLES }, "./schema", ["public", "audit_*"]);
    await reset();
    await client.query("CREATE SCHEMA audit_log");
    await client.query(`CREATE FUNCTION audit_log.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END;'`);
    await client.query(`CREATE TRIGGER touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION audit_log.touch()`);
    process.chdir(dir);
    expect(await run(["pull"]), output.join("\n")).toBe(0);
    expect(readFileSync(path.join(dir, "schema/pg-extras.ts"), "utf8")).toContain('schema: "audit_log"');
    expect(output.join("\n")).not.toContain("Other schemas");
    expect(await run(["check"])).toBe(0);
  });

  async function project(files: Record<string, string>, schema: string | string[], schemaFilter?: string[]): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), content);
    }
    // Imported files name the package, so give the project one that points at this source tree.
    const pkg = path.join(dir, "node_modules/drizzle-pg-extras");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "drizzle-pg-extras", type: "module", exports: "./index.ts" }));
    writeFileSync(path.join(pkg, "index.ts"), `export * from ${JSON.stringify(source)};\n`);
    // Without its own package.json the project would resolve the name to this repository's build.
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", type: "module" }));
    writeConfig(schema, schemaFilter);
  }

  function writeConfig(schema: string | string[], schemaFilter?: string[]): void {
    writeFileSync(
      path.join(dir, "drizzle.config.ts"),
      `export default ${JSON.stringify({ dialect: "postgresql", schema, out: "./drizzle", schemaFilter, dbCredentials: { url } })};\n`,
    );
  }

  /** An empty database, then the project's tables through drizzle-kit. */
  async function reset(): Promise<void> {
    await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await client.query("DROP SCHEMA IF EXISTS audit_log CASCADE");
    await client.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.query("CREATE SCHEMA public");
    for (const args of [["generate", "--name", "init"], ["migrate"]]) {
      const result = kitExec([...args, "--config", "drizzle.config.ts"]);
      expect(result.status, result.stderr + result.stdout).toBe(0);
    }
  }

  function kitExec(args: string[]) {
    return spawnSync(process.execPath, [kit, ...args], { cwd: dir, encoding: "utf8", env: process.env });
  }

  async function inventory(): Promise<unknown> {
    const { rows } = await client.query(`
      SELECT pg_get_functiondef(p.oid) AS def, btrim(p.prosrc, E' \\n') AS body, obj_description(p.oid) AS comment
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') ORDER BY p.oid::regprocedure::text`);
    const functions = rows.map((row: { def: string; body: string; comment: string | null }) => ({
      // Everything before the body, which createFunctionSql puts on its own lines.
      header: row.def.split(/\nAS \$/)[0],
      body: row.body,
      comment: row.comment,
    }));
    const triggers = await client.query(`
      SELECT pg_get_triggerdef(t.oid) AS def, t.tgenabled AS enabled, obj_description(t.oid) AS comment
      FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1`);
    const comments = await client.query(`
      SELECT classoid::regclass::text AS kind, pg_describe_object(classoid, objoid, objsubid) AS label, description
      FROM pg_description WHERE classoid IN ('pg_class'::regclass, 'pg_type'::regclass, 'pg_constraint'::regclass)
        AND pg_describe_object(classoid, objoid, objsubid) ~ 'users|ledger|stray|user_role' ORDER BY 1, 2`);
    return { functions, triggers: triggers.rows, comments: comments.rows };
  }
});

function typeErrors(file: string): string[] {
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    types: ["node"],
  });
  return ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n"));
}
