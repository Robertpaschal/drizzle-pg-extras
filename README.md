# drizzle-pg-extras

Declare the Postgres objects Drizzle still can't model — functions, triggers, comments, extensions, partitioned tables, and TimescaleDB hypertables — in TypeScript next to your Drizzle tables, and turn them into ordinary SQL migration files.

`drizzle-kit migrate` applies those files. This package does not patch Drizzle. If Drizzle later generates the same objects itself, the SQL you already committed stays valid.

## Why

These are open Drizzle requests, and the v1.0.0-rc.5 notes don't add them. [PR #4844](https://github.com/drizzle-team/drizzle-orm/pull/4844) is still unmerged.

| Gap | Request |
| --- | --- |
| `CREATE FUNCTION` / `CREATE TRIGGER` | [drizzle-orm#843](https://github.com/drizzle-team/drizzle-orm/issues/843) |
| `COMMENT ON` tables, columns, enums, views, routines, indexes, constraints, extensions | [drizzle-orm#886](https://github.com/drizzle-team/drizzle-orm/issues/886) |
| `CREATE EXTENSION` | [drizzle-orm#2124](https://github.com/drizzle-team/drizzle-orm/issues/2124) |
| Partitioned tables | [drizzle-orm#2854](https://github.com/drizzle-team/drizzle-orm/issues/2854) |
| TimescaleDB hypertables | [drizzle-orm#2962](https://github.com/drizzle-team/drizzle-orm/issues/2962) |

Smaller packages already cover one of those pieces each: [`drizzle-triggers`](https://github.com/RagedPanda/drizzle-triggers), [`@onozaty/drizzle-db-comments-generator`](https://github.com/onozaty/drizzle-db-comments-generator), and [`drizzle-partition`](https://github.com/Rezarys/drizzle-partition). This package is the Postgres slice people keep asking to put in one schema: functions, triggers, comments, extensions, partitions, and TimescaleDB hypertables. `drizzle-partition` rewrites the `CREATE TABLE` drizzle-kit already wrote. This package leaves that file alone and appends a migration. See [Partitioning](#partitioning) and [TimescaleDB](#timescaledb).

## Example

```ts
import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { pgExtension, updatedAtTrigger, withComment } from "drizzle-pg-extras";

export const pgcrypto = pgExtension("pgcrypto");

export const users = withComment(pgTable("users", {
  id: serial("id").primaryKey(),
  email: withComment(text("email").notNull(), "Login email"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}), "Application users");

export const touchUsers = updatedAtTrigger(users, users.updatedAt);
```

```sh
drizzle-kit generate && drizzle-pg-extras generate && drizzle-kit migrate
```

`drizzle-pg-extras generate` writes this migration for that schema, after a header line naming the package version. `drizzle-kit generate` still writes the `CREATE TABLE`.

```sql
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."set_updated_at"()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $function$
BEGIN
  NEW."updated_at" = now();
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
COMMENT ON COLUMN "public"."users"."email" IS 'Login email';
--> statement-breakpoint
COMMENT ON TABLE "public"."users" IS 'Application users';
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "users_set_updated_at"
BEFORE UPDATE ON "public"."users"
FOR EACH ROW
EXECUTE FUNCTION "public"."set_updated_at"();
```

`updatedAtTrigger` is the case from issue #843: a `BEFORE UPDATE` trigger that sets the column to `now()` for every update, including ones that never go through Drizzle. A hand-written function looks like this:

```ts
export const setUpdatedAt = pgFunction("set_updated_at", {
  returns: "trigger",
  language: "plpgsql",
  body: "BEGIN NEW.updated_at = now(); RETURN NEW; END;",
});

export const touchUsers = pgTrigger("users_set_updated_at", {
  table: users,
  timing: "before",
  events: ["update"],
  columns: [users.email], // UPDATE OF, and the column must belong to `users`
  when: ({ OLD, NEW }) => sql`${OLD.email} IS DISTINCT FROM ${NEW.email}`,
  function: setUpdatedAt,
});
```

`columns` is `UPDATE OF`. `when` is rendered to text and scanned when `pgTrigger` runs. [Triggers](#triggers) lists what that scan rejects and what is left for Postgres. Constraint triggers, transition tables, `INSTEAD OF` on a view, and `enabled: false` are in that section too.

The first `generate` writes a migration. The next one writes nothing until a definition changes. Only the difference is emitted, and the statements themselves are idempotent (`CREATE OR REPLACE`, `IF NOT EXISTS`, `DROP … IF EXISTS`).

## Install

```sh
npm install drizzle-pg-extras
```

Peer dependency: `drizzle-orm` `>=0.36.4`, including 1.0 (tested with 0.45 and `1.0.0-rc.5`). `drizzle-kit` `>=0.31.0` or 1.0 is optional and only needed to apply migrations. Node.js 18 or newer.

Put the definitions in the same files your `drizzle.config.ts` `schema` already points at, and export them. The CLI reads that config (dialect, schema, `out`, `casing`, `breakpoints`, `migrations.prefix`, and for `pull` also `schemaFilter` and `dbCredentials`). `paths` from your `tsconfig.json` work in schema files.

```json
{
  "scripts": {
    "db:generate": "drizzle-kit generate && drizzle-pg-extras generate",
    "db:check": "drizzle-pg-extras check",
    "db:migrate": "drizzle-kit migrate"
  }
}
```

`drizzle-pg-extras check` exits 1 when a definition changed and no migration was written. Use it in CI.

Run `drizzle-kit generate` first when a trigger or comment targets a table. The table migration has to land above the trigger migration in the journal. Extensions that a column type depends on (PostGIS, for example) are the opposite: that `CREATE EXTENSION` has to run before the table migration. On a new project, generate the extension migration before the first `drizzle-kit generate`, then add triggers and generate again. This package only appends migrations. It will not insert one in front of a migration you have already committed.

Already have triggers in hand-written migrations? See [Move an existing project](#move-an-existing-project).

## Move an existing project

`drizzle-pg-extras pull` reads the functions, triggers, and comments that are already in your database and writes them as declarations, so you don't retype them. There is no migration to run afterwards.

1. Apply every migration to a database, and point `dbCredentials` in `drizzle.config.ts` at it (or pass `--url`). `pull` connects with the `pg` or `postgres` package your project already has. It reads in one read-only transaction and changes nothing in the database.
2. Run `drizzle-pg-extras pull`. It writes `pg-extras.ts` next to your schema, or the path you give with `--file`, and records the definitions in `_pg-extras.json`. It never overwrites a file. If `schema` in your config names single files, `pull` prints the entry to add first, because `generate` would not see the new file.
3. Read the output. Everything it did not import is listed with the reason.
4. Run `drizzle-pg-extras check`. It reports that nothing changed. Commit the two files.

From then on, edit the declarations and run `generate` as usual. Keep the old migrations: they still create these objects on a new database.

```ts
// src/db/pg-extras.ts, as pull writes it
import { pgFunction, pgTrigger } from "drizzle-pg-extras";
import { users } from "./schema";

export const setUpdatedAt = pgFunction("set_updated_at", {
  returns: "trigger",
  body: `BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;`,
});

export const usersSetUpdatedAt = pgTrigger("users_set_updated_at", {
  table: users,
  timing: "before",
  events: ["update"],
  function: setUpdatedAt,
});
```

What it does not import stays in the database and in your existing migrations, and later `generate` runs leave it alone:

- Functions that `pgFunction` cannot declare: procedures, aggregates, languages other than `plpgsql` and `sql`, `RETURNS TABLE`, `OUT` / `INOUT` / `VARIADIC` arguments, SQL-standard bodies (`RETURN` or `BEGIN ATOMIC`), `PARALLEL SAFE`, `LEAKPROOF`, a custom `COST` or `ROWS`, and `SET` for anything but `search_path`. A trigger that calls one is still imported and names it: `function: { name: "audit_row" }`.
- Comments on indexes, constraints, and view columns, and comments on tables your Drizzle schema does not export.
- Extensions, partitioned tables, and event triggers. `pull` names the ones it finds.
- Schemas outside `schemaFilter`, which defaults to `public`. `pull` names the ones that hold functions or triggers. On Supabase, a trigger on `auth.users` is one of these.

A trigger on a table that is not in your Drizzle schema is imported with `table: { name, schema }`.

## Recipes

Common jobs, each as schema code and the SQL `drizzle-pg-extras generate` puts in the migration. They all use this import:

```ts
import { bigserial, index, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { pgExtension, pgFunction, pgTrigger, updatedAtTrigger, withComment } from "drizzle-pg-extras";
```

The same code is in [`tests/fixtures/recipes.ts`](tests/fixtures/recipes.ts). A unit test fails if this README and that file drift apart, and an integration test applies the file with `drizzle-kit migrate` on Postgres 16 and checks each behaviour described below.

### Keep `updated_at` current on every update

```ts
export const posts = pgTable("posts", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const postsUpdatedAt = updatedAtTrigger(posts, posts.updatedAt);
```

<details>
<summary>SQL it writes</summary>

```sql
CREATE OR REPLACE FUNCTION "public"."set_updated_at"()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $function$
BEGIN
  NEW."updated_at" = now();
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "posts_set_updated_at"
BEFORE UPDATE ON "public"."posts"
FOR EACH ROW
EXECUTE FUNCTION "public"."set_updated_at"();
```

</details>

The trigger runs for every `UPDATE`, including raw SQL and other services, and it overwrites a value the statement sets itself. A bulk `UPDATE` touches `updated_at` on every row it changes.

### Append-only audit log

`posts_audit` writes one `audit_log` row per inserted, updated or deleted `posts` row, with the row before and after as JSON. `audit_log_append_only` rejects `UPDATE`, `DELETE` and `TRUNCATE` on the log itself. To audit another table, add another `pgTrigger` that calls `recordChange`.

```ts
export const auditLog = pgTable("audit_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  tableName: text("table_name").notNull(),
  operation: text("operation").notNull(),
  oldRow: jsonb("old_row"),
  newRow: jsonb("new_row"),
  at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
});

export const recordChange = pgFunction("record_change", {
  returns: "trigger",
  language: "plpgsql",
  body: `BEGIN
  INSERT INTO audit_log (table_name, operation, old_row, new_row)
  VALUES (TG_TABLE_NAME, TG_OP,
    CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
  RETURN NULL;
END;`,
});

export const postsAudit = pgTrigger("posts_audit", {
  table: posts,
  timing: "after",
  events: ["insert", "update", "delete"],
  function: recordChange,
});

export const rejectChange = pgFunction("reject_change", {
  returns: "trigger",
  language: "plpgsql",
  body: `BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;`,
});

export const auditLogAppendOnly = pgTrigger("audit_log_append_only", {
  table: auditLog,
  timing: "before",
  events: ["update", "delete", "truncate"],
  forEach: "statement",
  function: rejectChange,
});
```

<details>
<summary>SQL it writes</summary>

```sql
CREATE OR REPLACE FUNCTION "public"."record_change"()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $function$
BEGIN
  INSERT INTO audit_log (table_name, operation, old_row, new_row)
  VALUES (TG_TABLE_NAME, TG_OP,
    CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."reject_change"()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $function$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "audit_log_append_only"
BEFORE UPDATE OR DELETE OR TRUNCATE ON "public"."audit_log"
FOR EACH STATEMENT
EXECUTE FUNCTION "public"."reject_change"();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "posts_audit"
AFTER INSERT OR UPDATE OR DELETE ON "public"."posts"
FOR EACH ROW
EXECUTE FUNCTION "public"."record_change"();
```

</details>

- The audit row is written in the same transaction as the change. A rolled-back change leaves no audit row.
- `TRUNCATE posts` is not logged. Row triggers do not fire on `TRUNCATE`.
- The function runs as the caller (`SECURITY INVOKER`), so the role that writes `posts` needs `INSERT` on `audit_log`.
- Append-only holds against ordinary queries. A role that can run DDL can still disable or drop the trigger.

### Turn `DELETE` into a soft delete

```ts
export const documents = pgTable("documents", {
  id: serial("id").primaryKey(),
  body: text("body").notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

export const softDelete = pgFunction("soft_delete", {
  returns: "trigger",
  language: "plpgsql",
  body: `BEGIN
  EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL',
    TG_TABLE_SCHEMA, TG_TABLE_NAME)
  USING OLD.id;
  RETURN NULL;
END;`,
});

export const documentsSoftDelete = pgTrigger("documents_soft_delete", {
  table: documents,
  timing: "before",
  events: ["delete"],
  function: softDelete,
});
```

<details>
<summary>SQL it writes</summary>

```sql
CREATE OR REPLACE FUNCTION "public"."soft_delete"()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $function$
BEGIN
  EXECUTE format('UPDATE %I.%I SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL',
    TG_TABLE_SCHEMA, TG_TABLE_NAME)
  USING OLD.id;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "documents_soft_delete"
BEFORE DELETE ON "public"."documents"
FOR EACH ROW
EXECUTE FUNCTION "public"."soft_delete"();
```

</details>

`DELETE FROM documents` sets `deleted_at` and keeps the row. Deleting a row that is already soft-deleted changes nothing.

- Postgres reports 0 rows deleted, so `db.delete(documents).returning()` returns `[]`.
- The table needs an `id` primary key and a `deleted_at` column. The function looks them up by name.
- Reads still see soft-deleted rows. Filter on `deleted_at IS NULL` in your queries or a view.
- Do not use it on a table that a parent reaches with `ON DELETE CASCADE`. On Postgres 16 the cascaded delete is skipped without an error, the parent row is deleted, and the child row is left pointing at it.
- To really delete a row, disable the trigger in a migration you write (`ALTER TABLE documents DISABLE TRIGGER documents_soft_delete`).

### Comment a table and its columns

```ts
export const customers = withComment(pgTable("customers", {
  id: serial("id").primaryKey(),
  email: withComment(text("email").notNull(), "Login email. Unique per workspace."),
  stripeId: withComment(text("stripe_id"), "Stripe customer id, null until first checkout"),
}), "One row per paying account");
```

<details>
<summary>SQL it writes</summary>

```sql
COMMENT ON COLUMN "public"."customers"."email" IS 'Login email. Unique per workspace.';
--> statement-breakpoint
COMMENT ON COLUMN "public"."customers"."stripe_id" IS 'Stripe customer id, null until first checkout';
--> statement-breakpoint
COMMENT ON TABLE "public"."customers" IS 'One row per paying account';
```

</details>

The comments show up in `psql` (`\d+ customers`), `pg_dump`, and any tool that reads `pg_description`. `withComment` returns the same table, so queries are unchanged.

### Enable an extension (pg_trgm for fuzzy search)

```ts
export const pgTrgm = pgExtension("pg_trgm");

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
}, (t) => [
  index("products_name_trgm_idx").using("gin", t.name.op("gin_trgm_ops")),
]);
```

<details>
<summary>SQL it writes</summary>

```sql
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
```

</details>

The GIN index needs `pg_trgm` before drizzle-kit's `CREATE INDEX` runs, so the extension migration has to come first. On a new project, export only `pgTrgm`, run `drizzle-pg-extras generate`, then add the table and run `drizzle-kit generate`. On an existing project, run `drizzle-pg-extras generate` for the extension before `drizzle-kit generate` for the index. The extension has to be available on the server (`pg_trgm` ships with the standard contrib modules) and the migration role needs `CREATE` on the database. Then `WHERE name % 'widgit'` finds `widget`.

## What gets written

For the stable drizzle-kit 0.31 layout:

```text
drizzle/
  0001_pg_extras.sql          applied by drizzle-kit migrate
  0001_pg_extras.down.sql     not applied by drizzle-kit
  _pg-extras.json             full extras snapshot, commit this
  meta/_journal.json          one new entry, same shape kit writes
  meta/0001_snapshot.json     copy of the previous kit snapshot
```

The kit snapshot is copied the way `drizzle-kit generate --custom` copies it (new id, `prevId` pointing at the previous snapshot, schema body unchanged). A later `drizzle-kit generate` still diffs your tables, not these extras. `_pg-extras.json` sits outside `meta/` so kit does not try to parse it as a schema snapshot.

Up SQL is split on `--> statement-breakpoint`, which is what `drizzle-kit migrate` and `migrate()` from `drizzle-orm` expect.

Down SQL is the reverse diff: restore the previous function body, drop a trigger that was added, `COMMENT … IS NULL` for a comment that was removed. `drizzle-kit migrate` does not run `.down.sql`, and applying it does not delete the row in `__drizzle_migrations`. To roll back, run the down file yourself, then remove that journal entry and the matching migration row if kit's history should forget it too.

With drizzle-kit 1.0, migrations are one folder each (a timestamp directory with `migration.sql`). `generate` writes the same shape: a new directory with `migration.sql`, `down.sql`, and a `snapshot.json` that is an empty diff chained to the previous snapshot (`type: "diff"`, `prevIds` pointing at it), which is what `drizzle-kit generate --custom` writes. The directory always sorts after the last one, so kit never sees two base snapshots. An empty migrations folder gets the layout of the drizzle-kit installed in your project. Both layouts are covered by the test suite, against drizzle-kit 0.31 and 1.0.0-rc.5, including `drizzle-kit migrate` on Postgres.

```
drizzle/
  20261118090000_users/        written by drizzle-kit generate
  20261118090100_pg_extras/
    migration.sql              applied by drizzle-kit migrate
    down.sql                   not applied by drizzle-kit
    snapshot.json              empty diff, prevIds -> the users snapshot
  _pg-extras.json              full extras snapshot, commit this
```

## Programmatic API

```ts
import { defineExtras, generate, pgExtension, pgFunction, pgTrigger, renderIdempotent } from "drizzle-pg-extras";

const extras = defineExtras({
  extensions: [pgExtension("vector", { schema: "extensions" })],
  functions: [setUpdatedAt],
  triggers: [touchUsers],
  tables: [users], // picks up withComment() on the table and its columns
});

generate({ extras, out: "./drizzle", name: "touch_updated_at" });

// Full idempotent script. See "drizzle-kit push" below.
console.log(renderIdempotent(extras));
```

| Export | Role |
| --- | --- |
| `pgFunction(name, config)` | `plpgsql` or `sql`. Args are `IN` only. `returns` is a SQL type string or a Drizzle column (`users.id`). `searchPath: []` emits `SET search_path TO ''`. |
| `pgTrigger(name, config)` | Table, `pgView()`, or `{ name, schema }`. `columns` is `UPDATE OF`. `when` is SQL or `({ OLD, NEW }) => sql\`…\``. `constraint`, `referencing`, and `enabled` are in [Triggers](#triggers). |
| `updatedAtTrigger(table, column)` | `BEFORE UPDATE` trigger. `column` must be `date`, `time`, or `timestamp`. Tables that share a database column name share one function, `set_<column>`. |
| `pgExtension(name, { schema, version, cascade })` | `CREATE EXTENSION IF NOT EXISTS`, optionally `WITH SCHEMA` and `VERSION`. |
| `withComment(target, text)` | Table, column builder, enum, finished view or materialized view, `pgFunction`, trigger, extension, or an index / `unique` / `check` / `primaryKey` / `foreignKey` builder. Returns the same object. Does not change Drizzle's SQL. |
| `commentOn(target, text)` | Same `COMMENT ON` output for a table, column, enum, view, function, trigger, or extension you already hold. Indexes and constraints use `withComment` inside the table callback. |
| `partitionedTable(table, { method, columns })` | Marks a drizzle-kit table as `RANGE`, `LIST`, or `HASH`. The migration converts the empty table. See [Partitioning](#partitioning). |
| `pgPartition(name, { parent, ...bounds })` | `CREATE TABLE ... PARTITION OF`. Bounds are `from`/`to`, `in`, `modulus`/`remainder`, or `default: true`. |
| `pgAttachPartition(table, { parent, ...bounds })` | `ALTER TABLE ... ATTACH PARTITION` for a table drizzle-kit already created. |
| `pgDetachPartition(table, { parent })` | `ALTER TABLE ... DETACH PARTITION`. The table is kept. |
| `hypertable(table, config)` | `create_hypertable` with `if_not_exists`, plus optional compression, a retention policy, and a compression policy. Requires `pgExtension("timescaledb")`. See [TimescaleDB](#timescaledb). |
| `defineExtras` / `collectExtras` | Bundle objects, or scan a module's exports (the CLI does the scan). |
| `generate` / `diffSnapshots` / `snapshotExtras` | Diff against the stored snapshot and write files. |
| `renderIdempotent` | Create-or-replace script for everything currently declared. No drops. |

`casing` from `drizzle.config.ts` is applied to key-named columns (`updatedAt` with `snake_case` becomes `updated_at`), same as drizzle-kit. Explicit database names are left alone.

A function's identity is `schema.name(arg types)`. Two overloads can coexist. A body, volatility, security, or `search_path` change is `CREATE OR REPLACE` (the oid stays, so triggers are left in place). A return type or argument type change is `DROP FUNCTION` plus create, and triggers that call that function are dropped and created around it. Postgres will not `CREATE OR REPLACE` a new return type.

Comments that disappear become `COMMENT … IS NULL`. If the table, column, enum, view, index, or constraint also left the schema, the null comment is omitted: drizzle-kit's migration drops the comment with the object. The same omission applies when this package drops the function, trigger, or extension in the same file. Removing a column that a trigger's `UPDATE OF` or `WHEN` still references takes two generates: change the trigger first, then drop the column. Postgres will not drop the column while the trigger depends on it.

```ts
import { sql } from "drizzle-orm";
import { check, index, pgEnum, pgTable, pgView, serial, text, unique } from "drizzle-orm/pg-core";
import { pgFunction, withComment } from "drizzle-pg-extras";

export const role = withComment(pgEnum("user_role", ["admin", "member"]), "Account role");

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
  role: role("role").notNull(),
}, (table) => [
  withComment(index("users_email_idx").on(table.email), "Lookup by email"),
  withComment(unique("users_email_key").on(table.email), "One email"),
  withComment(check("users_email_check", sql`length(${table.email}) > 0`), "Email is not empty"),
]);

export const activeUsers = withComment(
  pgView("active_users", { email: withComment(text("email"), "Visible email") }).as(sql`select email from users`),
  "Users visible to the app",
);

export const setUpdatedAt = withComment(pgFunction("set_updated_at", {
  returns: "trigger",
  language: "plpgsql",
  body: "BEGIN NEW.updated_at = now(); RETURN NEW; END;",
}), "Sets updated_at");
```

`COMMENT ON` is idempotent. A removed comment is `COMMENT … IS NULL`. Run `drizzle-kit generate` before `drizzle-pg-extras generate` when the comment targets an enum, view, index, or constraint, so that object exists before the comment runs. A later `drizzle-kit generate` still reports no schema changes: the comment is not part of the kit snapshot.

## Triggers

These sit next to the Drizzle tables they name. `profileEmails` is a `pgView`. The functions return `trigger`.

```ts
export const rejectNegative = pgFunction("reject_negative", {
  returns: "trigger",
  language: "plpgsql",
  body: `BEGIN
  IF NEW.amount < 0 THEN
    RAISE EXCEPTION 'negative balance';
  END IF;
  RETURN NEW;
END;`,
});

export const balancesAmount = pgTrigger("balances_amount", {
  table: balances,
  timing: "after",
  events: ["insert", "update"],
  columns: [balances.amount],
  constraint: { deferrable: true, initially: "deferred", from: customers },
  function: rejectNegative,
});

export const ledgerInserted = pgTrigger("ledger_inserted", {
  table: ledger,
  timing: "after",
  events: ["insert"],
  forEach: "statement",
  referencing: { newTable: "inserted" },
  function: countInserted,
});

export const profileEmailsInsert = pgTrigger("profile_emails_insert", {
  table: profileEmails, // pgView(...)
  timing: "instead of",
  events: ["insert"],
  function: insertProfile,
});

export const profilesGuard = pgTrigger("profiles_guard", {
  table: profiles,
  timing: "before",
  events: ["delete"],
  function: raiseAlways,
  enabled: false, // ALTER TABLE ... DISABLE TRIGGER
});
```

`constraint: true` is `CREATE CONSTRAINT TRIGGER ... NOT DEFERRABLE`. `deferrable: true` defaults to `INITIALLY IMMEDIATE`. `initially: "deferred"` requires `deferrable: true`. `from` is the referenced table in `FROM`. These are the deferrable trigger case from [drizzle-orm#1429](https://github.com/drizzle-team/drizzle-orm/issues/1429). `SET CONSTRAINTS` uses the trigger name. Postgres has no `CREATE OR REPLACE` for constraint triggers, so the first migration is `DROP TRIGGER IF EXISTS` plus `CREATE`, and a later change drops and creates again. A comment on that trigger is written again in the same migration.

`referencing` is `REFERENCING OLD TABLE AS ... NEW TABLE AS ...`. The names are quoted identifiers. The trigger function reads them as tables (`SELECT count(*) FROM inserted`). `oldTable` is the before-image (`UPDATE` or `DELETE`). `newTable` is the after-image (`INSERT` or `UPDATE`). One event only. `FOR EACH ROW` and `FOR EACH STATEMENT` are both valid. The transition table is the whole statement either way.

`enabled: false` appends `ALTER TABLE ... DISABLE TRIGGER`. `"always"` appends `ENABLE ALWAYS TRIGGER`, which also fires while a logical replication subscriber applies changes, and `"replica"` appends `ENABLE REPLICA TRIGGER`, which fires only then. `enabled: true` after any of these emits `ENABLE TRIGGER` and leaves the definition in place. `CREATE OR REPLACE` turns a trigger back to plain `ENABLE`, so a definition change repeats the statement.

`withComment` on a trigger still emits `COMMENT ON TRIGGER ... ON table`. A normal `CREATE OR REPLACE` keeps that comment. A constraint trigger that is dropped and created gets the comment statement again.

`when` is a string or a `sql` fragment, or, on a Drizzle table, `({ OLD, NEW }) => sql\`…\`` (the callback may return a string). TypeScript types `OLD` and `NEW` as that table's columns. The callback inserts each column as `OLD."name"` or `NEW."name"`. A string is used as written. A `sql` fragment is rendered to text. Neither is compared to the table's columns, and the expression is not checked as a boolean. `pgTrigger` renders the clause, omits an empty one, and strips a trailing `;`. It throws if a `;` is still present, if the trigger is `INSTEAD OF`, or if a scan of the text finds the word `SELECT` or `EXISTS`, the word `OLD` or `NEW` on a statement trigger, `OLD` when the events include `INSERT`, or `NEW` when the events include `DELETE`. The scan skips comments, quoted strings, quoted identifiers, and dollar quotes, and it does not parse SQL. Inside `E'...'` and `U&'...'` escape strings a backslash escapes the next character, so `\'` is a literal quote. The snapshot render runs that scan again, with the same casing rules as the rest of the snapshot. The stored text is written as `WHEN ( ... )`. Postgres reports any other error when the migration runs.

### Trigger limits

- Constraint triggers are `AFTER` and `FOR EACH ROW` on a table. `WHEN` on one is evaluated when the row changes, including when the trigger itself is deferred.
- `UNIQUE` and foreign keys are still drizzle-kit's. This package does not add `DEFERRABLE` to those table constraints. `from` does not create a foreign key.
- Transition tables are `AFTER` triggers on tables, with one of `INSERT`, `UPDATE`, or `DELETE`. They cannot be combined with `UPDATE OF`, `TRUNCATE`, a constraint trigger, or a view.
- `INSTEAD OF` is a view trigger, `FOR EACH ROW`, without `WHEN`, without `UPDATE OF`, and without `TRUNCATE`.
- `BEFORE` and `AFTER` on a view are `forEach: "statement"`. Materialized views cannot have triggers.
- `WHEN` is the text scan above: the words `SELECT` or `EXISTS`, `OLD` or `NEW` on a statement trigger, `OLD` when the events include `INSERT`, and `NEW` when the events include `DELETE`.
- `ALTER TABLE ... DISABLE TRIGGER` does not work on a view, and neither do `ENABLE ALWAYS` and `ENABLE REPLICA`, so anything but `enabled: true` is rejected for views and for `INSTEAD OF`.
- A `{ name, schema }` relation skips the checks that need a Drizzle table or view. Postgres still rejects a view trigger that was declared as a table.
- Row-level transition triggers on a partition are rejected by Postgres when the migration runs. Foreign tables are not detected through `{ name, schema }`.
- A view column is matched by view name and column name. Drizzle's view column alias does not carry the schema, so two views with the same name in different schemas are not told apart.

## Partitioning

Postgres accepts `PARTITION BY` only on `CREATE TABLE`. There is no `ALTER TABLE ... PARTITION BY`. drizzle-kit has already written a normal `CREATE TABLE` by the time this package runs, and this package does not rewrite that file (that is what `drizzle-partition` does).

`partitionedTable()` takes the other road. You keep the table in the Drizzle schema, so drizzle-kit still owns columns, indexes, and foreign keys. `generate` appends a migration that rebuilds the table as partitioned **when it is empty**, and raises when it has any rows. Run `drizzle-kit generate` first, then `drizzle-pg-extras generate`, then `drizzle-kit migrate`, and load data after that. Doing it in one `drizzle-kit migrate` is the normal case: kit creates the empty table, then this migration converts it, before the application writes rows.

The tradeoff is that conversion is a rebuild, not a flag. It is safe on an empty table and refused on a table that already has data. A helper that emitted the parent `CREATE TABLE` itself would avoid the rebuild, but then the table would have to stay out of drizzle-kit or kit would create it a second time, and this package would have to own later column changes. Keeping the table in the Drizzle schema is the point of fitting the rest of this package.

```ts
import { integer, pgTable, serial, text, timestamp, primaryKey } from "drizzle-orm/pg-core";
import { partitionedTable, pgAttachPartition, pgPartition } from "drizzle-pg-extras";

export const events = pgTable("events", {
  id: serial("id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  region: text("region").notNull(),
  payload: text("payload").notNull(),
}, (t) => [
  primaryKey({ columns: [t.id, t.createdAt] }),
]);

export const eventsByTime = partitionedTable(events, {
  method: "range", // "list" or "hash"
  columns: [events.createdAt],
});

export const events2024 = pgPartition("events_2024", {
  parent: events,
  from: ["2024-01-01"],
  to: ["2025-01-01"],
});

export const eventsDefault = pgPartition("events_default", {
  parent: events,
  default: true,
});

export const eventsArchive = pgTable("events_archive", {
  id: integer("id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  region: text("region").notNull(),
  payload: text("payload").notNull(),
}, (t) => [
  primaryKey({ columns: [t.id, t.createdAt] }),
]);

export const attachArchive = pgAttachPartition(eventsArchive, {
  parent: events,
  from: ["2020-01-01"],
  to: ["2024-01-01"],
});

// Later, instead of attachArchive:
// export const detachArchive = pgDetachPartition(eventsArchive, { parent: events });
```

`pgPartition` creates a child with `CREATE TABLE ... PARTITION OF`. List bounds use `in: ["en", "en-US"]` (a tuple per row when the key has several columns). Hash bounds use `modulus` and `remainder`. `from: ["MINVALUE"]` and `to: ["MAXVALUE"]` are the range keywords, not strings. Export `partitionedTable()` as well as the children. The CLI only sees what the schema module exports.

Every primary key and unique constraint on a Drizzle table has to include the partition columns. Postgres requires that, and `partitionedTable()` rejects the table when one does not. A `{ name, schema }` parent skips that check because the columns are only strings.

Removing a `pgPartition` drops the child when the child is empty. `onRemove: "detach"` keeps the table and its rows instead. `pgAttachPartition` always detaches on remove, because drizzle-kit still owns that table. `pgDetachPartition` is the explicit form of that detach. Set `onRemove` when you declare the partition. It is written into `_pg-extras.json` the next time a migration is generated. Changing only `onRemove` does not write a migration file.

The statements are idempotent. Running the migration twice is a no-op when the parent is already partitioned the same way and the children are already attached. `renderIdempotent` emits the same create-or-attach script and does not drop partitions you removed from the schema.

The conversion copies columns, defaults, identity, indexes, checks, and column comments with `CREATE TABLE ... (LIKE ... INCLUDING ALL)`, then puts back outgoing and incoming foreign keys, triggers, row level security policies, grants, the table comment, and ownership. `serial` sequences are reassigned with `ALTER SEQUENCE ... OWNED BY` before the old table is dropped, so `nextval` keeps working. Index and constraint names are renamed back to the names drizzle-kit recorded. A later `drizzle-kit generate` still diffs your tables and reports no schema changes.

### Partition limits

- Empty parents only. A table that already has rows is not converted. Move those rows yourself.
- The partition key cannot be changed in place. `generate` throws. It also throws when a child bound changes. Recreating a partition would drop its rows, and this package will not do that quietly. Detach, copy, and attach in a migration you write.
- Hash parents cannot have a `DEFAULT` partition. Postgres rejects it.
- A table you attach has to match the parent already: column order, `NOT NULL`, unique indexes, and check constraints. Postgres checks that at `ATTACH` and the error is Postgres's.
- Views and materialized views that depend on the parent are not rewritten. The migration raises and leaves the table in place. Drop the views first.
- No expression keys such as `PARTITION BY RANGE (date_trunc('month', created_at))`, no sub-partitions, and no tablespaces.
- No `DETACH PARTITION CONCURRENTLY`. `drizzle-kit migrate` runs each migration in a transaction, and `CONCURRENTLY` cannot run there.
- `drizzle-kit push` does not read these definitions. Partition children are real tables kit did not declare, so push can offer to drop them. The supported path is generate, then migrate. If you push anyway, exclude the children with `tablesFilter`.
- A later drizzle-kit migration that drops and recreates the parent (some column type changes) drops the partitions with it. The extras snapshot already says the table is partitioned, so this package will not emit the conversion again. Repair that kit migration by hand.
- Down SQL drops created partitions when they are empty, detaches attached tables, and converts the parent back when it is empty. It raises when a created partition still has rows. `drizzle-kit migrate` does not run the down file.

## TimescaleDB

This is a community package. It is not an official Timescale or Tiger Data tool, and it is not part of Drizzle. Nobody at Timescale reviewed this SQL. It generates the calls people asked for on [drizzle-orm#2962](https://github.com/drizzle-team/drizzle-orm/issues/2962): turn a normal table into a hypertable, then optionally compress it and add retention and compression policies.

The table stays in the Drizzle schema, so drizzle-kit still owns columns, indexes, and keys. `generate` appends `SELECT create_hypertable(..., if_not_exists => TRUE)`. That is the same shape as the custom migration in the issue thread. Timescale's newer `CREATE TABLE ... WITH (tsdb.hypertable)` has to be on the `CREATE TABLE` itself, and this package does not rewrite the file drizzle-kit already wrote.

`pgExtension("timescaledb")` has to be exported from the schema. `generate` throws if it is missing, and it writes `CREATE EXTENSION` before `create_hypertable` when both are new. A hypertable does not need the extension before the table: drizzle-kit creates an ordinary table, then this migration converts it. Run `drizzle-kit generate`, then `drizzle-pg-extras generate`, then `drizzle-kit migrate`, and load data after that.

```ts
import { integer, pgTable, text, timestamp, primaryKey } from "drizzle-orm/pg-core";
import { hypertable, pgExtension } from "drizzle-pg-extras";

export const timescale = pgExtension("timescaledb");

export const metrics = pgTable("metrics", {
  time: timestamp("time", { withTimezone: true }).notNull(),
  deviceId: text("device_id").notNull(),
  value: integer("value").notNull(),
}, (t) => [
  primaryKey({ columns: [t.time, t.deviceId] }),
]);

export const metricsHypertable = hypertable(metrics, {
  timeColumn: metrics.time,
  chunkTimeInterval: "1 day", // omitted: Timescale's default is 7 days
  partitioningColumn: metrics.deviceId, // hash dimension; requires numberPartitions
  numberPartitions: 4,
  migrateData: false, // true makes create_hypertable copy rows that are already in the table
  compression: {
    segmentBy: [metrics.deviceId],
    orderBy: [{ column: metrics.time, direction: "desc", nulls: "last" }],
  },
  retention: { dropAfter: "6 months", scheduleInterval: "1 day" },
  compressionPolicy: { compressAfter: "7 days" },
});
```

`chunkTimeInterval`, `dropAfter`, `compressAfter`, and `scheduleInterval` are interval strings such as `"7 days"` or `"1 day 12 hours"`. They are quoted into `INTERVAL '...'`. `compression: {}` enables compression with Timescale's defaults. A compression policy requires `compression`, because Timescale rejects the policy until compression is on.

Every primary key and unique index on a Drizzle table has to include the time column and the space column, when you set one. Timescale requires that, and `hypertable()` rejects the table when one does not. The time column has to be `NOT NULL` and a `date`, `timestamp`, or `timestamptz`. A `{ name, schema }` table with string column names skips those checks.

The statements are idempotent. `create_hypertable`, `add_retention_policy`, and `add_compression_policy` all pass `if_not_exists => TRUE`, and the compression `ALTER TABLE` can run again. Running the migration twice is a no-op when the hypertable, settings, and policies are already in place. `if_not_exists` does not change an existing policy's interval, so a later edit removes the policy and adds it again. A later `chunkTimeInterval` emits `set_chunk_time_interval`. Adding `partitioningColumn` after the hypertable exists emits `add_dimension`. `migrateData` is read only when the hypertable is first created; changing it later does not write a migration.

A later `drizzle-kit generate` still diffs your tables and reports no schema changes. `_pg-extras.json` from 0.4.0 still loads. Hypertable keys are added the next time a migration is written.

### Timescale limits

- Continuous aggregates are out of scope. They are materialized views with `timescaledb.continuous`, and `drizzle-kit generate` rewrites views, which drops those options. Owning the `SELECT` would also make this package responsible for later column changes. Keep the custom migration from the issue (`CREATE MATERIALIZED VIEW ... WITH (timescaledb.continuous)` and `add_continuous_aggregate_policy`) and, if you query the view, declare it with Drizzle's `materializedView(...).existing()`.
- The time column cannot be an integer. Integer time needs `set_integer_now_func` and integer chunk sizes, and the policies below are intervals.
- The time column cannot be changed. An existing space partition cannot be removed or pointed at a different column or partition count. `generate` throws. Move the data in a migration you write. The down file for a migration that only added a space partition leaves that dimension in place.
- Clearing `chunkTimeInterval` is not generated. Set the new interval. The down file for a migration that set an interval for the first time leaves that interval in place.
- Removing `hypertable()` while the Drizzle table stays is an error. This package will not pretend it turned the hypertable back into a regular table. Remove the table from the Drizzle schema in the same change and `drizzle-kit` drops it, or drop it in a custom migration.
- Down SQL removes policies and turns compression off. It leaves the hypertable in place, and it does not `DROP EXTENSION timescaledb` while that hypertable still exists, because the drop would fail. `ALTER TABLE ... SET (timescaledb.compress = false)` fails if a chunk is already compressed. Decompress those chunks yourself first. `drizzle-kit migrate` does not run the down file.
- `create_hypertable` errors with `table "..." is not empty` unless `migrateData: true`. Migrating data takes a lock and rewrites the rows into chunks.
- Compression is emitted as `timescaledb.compress`, `timescaledb.compress_segmentby`, `timescaledb.compress_orderby`, and `add_compression_policy`. Current TimescaleDB still accepts those names and treats them as the columnstore. This package does not emit `timescaledb.enable_columnstore` or `add_columnstore_policy`.
- No `by_range()` / `by_hash()`, reorder policies, retention `drop_created_before`, compression `compress_created_before`, tablespaces, or sparse indexes.
- `create_hypertable` still creates its default index on the time column. That index is not in the Drizzle schema.
- Chunks live in `_timescaledb_internal`, next to the `_timescaledb_catalog` and `_timescaledb_config` schemas. `drizzle-kit push` and `drizzle-kit pull` can treat those as tables you forgot to declare. `generate` does not. The supported path is generate, then migrate.
- A later drizzle-kit migration that drops and recreates the parent (some column type changes) drops the hypertable with it. The extras snapshot already says the table is a hypertable, so this package will not emit `create_hypertable` again. Repair that kit migration by hand.
- A `{ name, schema }` parent skips the NOT NULL, type, and unique-index checks.

## drizzle-kit push

`drizzle-kit push` does not read this package and does not run files in the migrations folder. It will not create functions, triggers, comments, extensions, partitions, or hypertables.

Kit 0.31 has no trigger diff, so push does not drop a trigger it never declared. A push that drops or recreates the table still drops that table's triggers and comments, because Postgres drops them with the table. Functions are not attached to the table and stay. Extensions are not created. An extension that installs its own tables (PostGIS) can show up as relations push wants to delete; set `extensionsFilters: ["postgis"]` in `drizzle.config.ts` for that case. Partition children show up the same way: they are tables in the database that are not in the Drizzle schema, and push can try to drop them. Timescale chunks and catalog tables show up the same way. Exclude those names with `tablesFilter` if you push, or don't push.

The supported path is `drizzle-kit generate`, then `drizzle-pg-extras generate`, then `drizzle-kit migrate`. If you use push for tables, apply the extras yourself with `renderIdempotent` (or by running the latest up file) after a push that recreated a table. See [Known limitations](#known-limitations).

## Known limitations

`generate` and `check` diff the current declarations against `_pg-extras.json`. They do not read the database catalog. Only `pull` does. When drizzle-kit drops and recreates a table, Postgres drops the triggers and comments on that table. The snapshot still contains them, and the schema still declares them, so the next `generate` writes nothing for them. Functions are not attached to the table and stay. Partitions and hypertables are the same kind of gap; see [Partition limits](#partition-limits) and [Timescale limits](#timescale-limits).

`renderIdempotent(extras)` snapshots the declarations you pass and prints idempotent SQL for them. Functions and ordinary triggers are `CREATE OR REPLACE`. A constraint trigger is `DROP TRIGGER IF EXISTS` plus `CREATE`. `enabled: false` adds `DISABLE TRIGGER`. Comments are `COMMENT ON`. Extensions are `CREATE EXTENSION IF NOT EXISTS`. Partitions are the conversion, create, attach, and detach statements. Hypertables are `create_hypertable` with `if_not_exists`, plus the compression `ALTER TABLE` and policy calls with `if_not_exists` when those are set. It does not drop objects removed from the schema. Run that script once the table exists again. An up file only repeats its own diff, so the latest up file recreates a trigger only when that `CREATE` is in the file.

`pull` adds what is missing from the schema. It does not compare a declaration you already have with the database, and it does not remove one whose object is gone.

## Compatibility

| | |
| --- | --- |
| drizzle-orm | `>=0.36.4` and 1.0. Tested with 0.45.3 and 1.0.0-rc.5. Drizzle 0.45 and v1.0.0-rc.5 still do not generate functions, triggers, comments, extensions, partitions, or hypertables. |
| drizzle-kit | `>=0.31.0` journal format. Tested with 0.31.11: `migrate` applies the file, and the next `generate` reports no schema changes. |
| drizzle-kit 1.0 rc | Writes the folder-per-migration layout with an empty diff snapshot, tested through `drizzle-kit generate`, `check` and `migrate` on 1.0.0-rc.5. A drizzle-kit 0.x journal folder still gets journal entries; upgrade it with `drizzle-kit up` before moving to 1.0. |
| PostgreSQL | 14 or newer (`CREATE OR REPLACE TRIGGER`). Tested on 16. |
| TimescaleDB | Hypertables, compression settings, retention policies, and compression policies. Tested with TimescaleDB 2.32 on PostgreSQL 16. CI uses `timescale/timescaledb:latest-pg16`. |
| Node.js | 18 or newer. ESM and CJS builds. |

## What it does not do yet

- Row level security policies. drizzle-kit already generates policies. The partition conversion copies policies that already exist on a parent; it does not author new ones.
- Creating views and materialized views. drizzle-kit does that. This package comments them and can put triggers on a view. Timescale continuous aggregates are included in that, on purpose. See [Timescale limits](#timescale-limits).
- `DEFERRABLE` on `UNIQUE` and foreign keys. Deferrable constraint triggers are in [Triggers](#triggers).
- `OUT`, `INOUT`, and `VARIADIC` function arguments. Function comments use the `IN` argument types.
- Comments on policies, sequences, rules, or individual enum labels.
- Comments on a column-level `.unique()`, `.primaryKey()`, or `.references()`. Declare `unique()`, `primaryKey()`, or `foreignKey()` in the extra config and wrap that builder.
- An index whose key is a SQL expression needs an explicit name before it can be commented. drizzle-kit requires that name too.
- `updatedAtTrigger`'s generated function has no comment of its own. Comment the trigger, or declare the function with `pgFunction` and comment that.
- Call `.as()` or `.existing()` before `withComment` on a view, and `.on()` before `withComment` on an index or unique constraint.
- Detecting drift. The diff is against `_pg-extras.json`, not `pg_catalog`. `pull` imports objects that are not declared yet. See [Known limitations](#known-limitations).
- MySQL, SQLite, and SingleStore.
- Creating the schema named in `WITH SCHEMA`. The schema has to exist (drizzle-kit can create it).
- Clearing an extension version pin, or moving an extension back to "no schema clause". Set the new version or schema explicitly. `ALTER EXTENSION … UPDATE` still depends on that extension shipping a downgrade path.
- Editing migrations that have already been applied. Generate a new file.

## CLI

```text
drizzle-pg-extras generate [--config drizzle.config.ts] [--name touch_updated_at]
drizzle-pg-extras check [--config drizzle.config.ts]
drizzle-pg-extras pull [--config drizzle.config.ts] [--file src/db/pg-extras.ts] [--url postgres://...]
```

## Development

```sh
npm install
npm test
npm run typecheck
npm run lint
```

Unit tests cover SQL generation and the snapshot diff, including comments, trigger rules, partition bounds, and hypertable SQL. `POSTGRES_URL` points the Postgres integration tests at a real server. One runs `drizzle-kit migrate`, checks that the trigger fires, and that comments on the table, column, enum, view, function, trigger, index, constraint, and extension exist. Another checks a deferred constraint trigger, transition tables, `INSTEAD OF` on a view, `UPDATE OF` / `WHEN`, and `DISABLE TRIGGER`. The pull test imports a hand-written database, checks that `check`, `generate`, and `drizzle-kit generate` have nothing to do, and applies the declarations back to compare them with the originals. The partition test checks range, list, and hash routing, attach, the empty-table guard, and the down file. `TIMESCALE_URL` points the Timescale test at a server with the extension. It checks `create_hypertable`, compression, both policies, a second generate that changes the chunk interval, the down file, and that `drizzle-kit generate` reports no schema changes. The recipes test applies `tests/fixtures/recipes.ts` in the order the [Recipes](#recipes) section gives and checks each behaviour it describes, and a unit test fails if the README's recipe code or SQL no longer matches that file. CI keeps the Postgres 16 job as it was and runs the Timescale test in a separate job on `timescale/timescaledb:latest-pg16`.

## License

MIT

Made by Robert Nnamani, [heypascal.me](https://heypascal.me)
