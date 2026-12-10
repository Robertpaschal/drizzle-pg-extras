import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { KIT_BIN as kit, migrationFile } from "../kit-version.js";
import { run } from "../../src/cli.js";

const url = process.env.POSTGRES_URL;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../.tmp");
const source = path.resolve(here, "../../src/index.ts");
const fixture = path.resolve(here, "../fixtures/recipes.ts");

// Applies the README recipes (tests/fixtures/recipes.ts) the way the README
// says to: extension migration first, then drizzle-kit generate, then
// drizzle-pg-extras generate, then drizzle-kit migrate. Then checks that each
// recipe does what the README claims.
describe.skipIf(!url)("README recipes", () => {
  it("apply with drizzle-kit migrate and behave as documented", async () => {
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(path.join(root, "recipes-"));
    const schema = readFileSync(fixture, "utf8").replace('"../../src/index.js"', JSON.stringify(source));
    writeFileSync(
      path.join(dir, "drizzle.config.ts"),
      `import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "postgresql",
  schema: "./schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.POSTGRES_URL! },
});
`,
    );

    const client = new pg.Client({ connectionString: url });
    await client.connect();
    const cwd = process.cwd();
    try {
      await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
      await client.query("DROP SCHEMA IF EXISTS public CASCADE");
      await client.query("DROP EXTENSION IF EXISTS pg_trgm CASCADE");
      await client.query("CREATE SCHEMA public");
      await client.query("GRANT ALL ON SCHEMA public TO CURRENT_USER");

      // 1. The extension the trigram index needs, before any table migration.
      writeFileSync(
        path.join(dir, "schema.ts"),
        `import { pgExtension } from ${JSON.stringify(source)};\nexport const pgTrgm = pgExtension("pg_trgm");\n`,
      );
      process.chdir(dir);
      expect(await run(["generate", "--name", "extensions"])).toBe(0);
      process.chdir(cwd);

      // 2. The full recipe schema: tables from drizzle-kit, then the extras.
      writeFileSync(path.join(dir, "schema.ts"), schema);
      const tables = kitExec(dir, ["generate", "--name", "tables", "--config", "drizzle.config.ts"]);
      expect(tables.status, tables.stderr + tables.stdout).toBe(0);
      process.chdir(dir);
      expect(await run(["generate", "--name", "recipes"])).toBe(0);
      process.chdir(cwd);

      const migrate = kitExec(dir, ["migrate", "--config", "drizzle.config.ts"]);
      expect(migrate.status, migrate.stderr + migrate.stdout).toBe(0);

      const upSql = readFileSync(migrationFile(path.join(dir, "drizzle"), "recipes"), "utf8");
      expect(upSql).not.toContain("pg_trgm");
      expect(upSql).toContain('CREATE OR REPLACE TRIGGER "posts_audit"');

      // updated-at: any UPDATE moves updated_at, even one that sets it explicitly.
      const post = await client.query<{ id: number }>("INSERT INTO posts (title) VALUES ('first') RETURNING id");
      const postId = post.rows[0]!.id;
      const touched = await client.query<{ moved: boolean }>(
        "UPDATE posts SET title = 'second', updated_at = '2000-01-01T00:00:00Z' WHERE id = $1 RETURNING updated_at > '2001-01-01T00:00:00Z' AS moved",
        [postId],
      );
      expect(touched.rows[0]!.moved).toBe(true);

      // audit-log: one row per change, with the before and after images.
      await client.query("DELETE FROM posts WHERE id = $1", [postId]);
      const audit = await client.query<{ operation: string; old_title: string | null; new_title: string | null }>(
        "SELECT operation, old_row->>'title' AS old_title, new_row->>'title' AS new_title FROM audit_log WHERE table_name = 'posts' ORDER BY id",
      );
      expect(audit.rows).toEqual([
        { operation: "INSERT", old_title: null, new_title: "first" },
        { operation: "UPDATE", old_title: "first", new_title: "second" },
        { operation: "DELETE", old_title: "second", new_title: null },
      ]);
      // ...and audit_log itself refuses UPDATE, DELETE and TRUNCATE.
      await expect(client.query("UPDATE audit_log SET operation = 'X'")).rejects.toThrow("audit_log is append-only");
      await expect(client.query("DELETE FROM audit_log")).rejects.toThrow("audit_log is append-only");
      await expect(client.query("TRUNCATE audit_log")).rejects.toThrow("audit_log is append-only");
      const kept = await client.query("SELECT 1 FROM audit_log");
      expect(kept.rowCount).toBe(3);

      // soft-delete: DELETE sets deleted_at and keeps the row. Postgres reports 0 rows deleted.
      const doc = await client.query<{ id: number }>("INSERT INTO documents (body) VALUES ('draft') RETURNING id");
      const docId = doc.rows[0]!.id;
      const deleted = await client.query("DELETE FROM documents WHERE id = $1 RETURNING id", [docId]);
      expect(deleted.rowCount).toBe(0);
      const first = await client.query<{ deleted_at: string | null }>(
        "SELECT deleted_at::text FROM documents WHERE id = $1",
        [docId],
      );
      expect(first.rows[0]!.deleted_at).not.toBeNull();
      await client.query("DELETE FROM documents WHERE id = $1", [docId]);
      const second = await client.query<{ same: boolean }>(
        "SELECT deleted_at::text = $2 AS same FROM documents WHERE id = $1",
        [docId, first.rows[0]!.deleted_at],
      );
      expect(second.rows[0]!.same).toBe(true);

      // comments: visible to psql \d+, pg_dump, and anything that reads pg_description.
      const comments = await client.query<{ table_comment: string; email: string; stripe: string }>(
        `SELECT obj_description('public.customers'::regclass) AS table_comment,
                col_description('public.customers'::regclass, 2) AS email,
                col_description('public.customers'::regclass, 3) AS stripe`,
      );
      expect(comments.rows[0]).toEqual({
        table_comment: "One row per paying account",
        email: "Login email. Unique per workspace.",
        stripe: "Stripe customer id, null until first checkout",
      });

      // extension: pg_trgm is installed before the GIN index that needs it.
      const indexDef = await client.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE indexname = 'products_name_trgm_idx'",
      );
      expect(indexDef.rows[0]!.indexdef).toContain("gin_trgm_ops");
      await client.query("INSERT INTO products (name) VALUES ('widget'), ('gadget')");
      const fuzzy = await client.query<{ name: string }>("SELECT name FROM products WHERE name % 'widgit'");
      expect(fuzzy.rows.map((row) => row.name)).toEqual(["widget"]);

      // drizzle-kit still sees no schema changes after the extras migration.
      const again = kitExec(dir, ["generate", "--name", "noop", "--config", "drizzle.config.ts"]);
      expect(again.status, again.stderr + again.stdout).toBe(0);
      expect(again.stdout).toContain("No schema changes");
    } finally {
      process.chdir(cwd);
      await client.end();
    }
  });
});

function kitExec(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [kit, ...args], {
    cwd,
    encoding: "utf8",
    env: process.env,
  });
}
