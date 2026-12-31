# Changelog

## Unreleased

- Docs: the README's first example now shows the migration SQL `drizzle-pg-extras generate` writes for it. The schema lives in `tests/fixtures/example.ts` and a unit test fails if the README's code or SQL drift from it ([#15](https://github.com/Robertpaschal/drizzle-pg-extras/pull/15)).

## 0.7.0

Move a project that already has triggers.

- `drizzle-pg-extras pull` reads functions, triggers, and comments from an existing database, writes them as declarations next to your schema, and records them in `_pg-extras.json`, so there is no migration to run. The database is only read. Anything it cannot import is listed with the reason, and stays in the database and in your existing migrations. See [Move an existing project](README.md#move-an-existing-project).
- `enabled: "always"` and `enabled: "replica"` emit `ENABLE ALWAYS TRIGGER` and `ENABLE REPLICA TRIGGER`.
- Fix: a schema folder whose `index.ts` re-exports the other files no longer fails on drizzle 0.x with `trigger "..." is declared more than once`. Two different definitions of one trigger or extension are still an error.
- Fix: `commentOn(users.email, ...)` works when `users` is declared in another schema file. Before, it failed with `column "email" does not belong to table "users"`.
- Fix: a trigger can pass `args` to a function that declares none, which is how `TG_ARGV` works. Before, that was rejected.
- Fix: schema files can import through `paths` from `tsconfig.json`, such as `@/lib/roles`, as they can with drizzle-kit. Before, the CLI failed with `Cannot find module`.
- `_pg-extras.json` from earlier versions still loads.

## 0.6.4

No library code or API changes.

- Docs: a Recipes section in the README (`updated_at` trigger, append-only audit log, soft delete, table and column comments, `pg_trgm` for fuzzy search), each with the SQL it generates and its limits. The recipes live in `tests/fixtures/recipes.ts`; a unit test keeps the README in step with that file, and an integration test applies it with `drizzle-kit migrate` and checks each behaviour. More npm keywords for those tasks ([#13](https://github.com/Robertpaschal/drizzle-pg-extras/pull/13)).
- Tests: the updated-at integration test no longer fails on a Postgres server east of UTC ([#12](https://github.com/Robertpaschal/drizzle-pg-extras/pull/12)).
- Releases are published from GitHub Actions with npm trusted publishing and provenance ([#11](https://github.com/Robertpaschal/drizzle-pg-extras/pull/11)).

## 0.6.3

Fix: the CLI runs when launched through npm's executable symlink, including `npx drizzle-pg-extras` and npm scripts. Previously those invocations could exit successfully without running the command.

## 0.6.2

Fix: the trigger `WHEN` scan now understands `E'...'` (and `U&'...'`) escape strings. Before, `\'` inside one was read as a doubled `''` pair, so the string never closed and the scan skipped the rest of the clause — an `INSERT` trigger `WHEN` like `NEW.note <> E'\'' OR OLD.status IS NULL` passed `generate` and Postgres rejected it at migrate. Reported by sunnatulla_dev on the "Five trigger WHEN clauses Postgres will reject" article.

## 0.6.1

Docs only: the README explains how trigger `WHEN` clauses are checked and the snapshot gap after a table is recreated ([#8](https://github.com/Robertpaschal/drizzle-pg-extras/pull/8)). No code or API changes.

## 0.6.0

Drizzle 1.0 support, for [#6](https://github.com/Robertpaschal/drizzle-pg-extras/issues/6).

- Works with `drizzle-orm` and `drizzle-kit` 1.0 (tested on `1.0.0-rc.5`) as well as 0.x. The peer ranges now admit 1.0 prereleases.
- Internals that moved in 1.0 go through a small compatibility layer: `Casing` and `CasingCache` (gone from `drizzle-orm` / `drizzle-orm/casing`), `PgDialect`'s `casing` option, `PgArray` (now `dimensions` on the column), and the untyped `column.table`. `withComment()` accepts 1.0 column builders, which no longer extend `ColumnBuilder` at runtime.
- drizzle-kit 1.0 folders: the new migration's `snapshot.json` is an empty `diff` chained through `prevIds`, the same thing `drizzle-kit generate --custom` writes, instead of a copy of the previous snapshot. The folder name always sorts after the last one, even within the same second, so kit never reports two base snapshots.
- An empty migrations folder follows the installed drizzle-kit: folder-per-migration for 1.0, the journal for 0.x.
- CI runs the suite against drizzle 0.x on Node 18 and 22, and against the 1.0 release candidate on Node 22.

## 0.5.0

TimescaleDB hypertables, for [drizzle-orm#2962](https://github.com/drizzle-team/drizzle-orm/issues/2962).

- `hypertable()` appends `create_hypertable(..., if_not_exists => TRUE)` for a table drizzle-kit already created. Optional `chunkTimeInterval`, `partitioningColumn` / `numberPartitions`, and `migrateData`.
- Optional compression settings, `add_retention_policy`, and `add_compression_policy`.
- `pgExtension("timescaledb")` is required. `generate` throws if it is not in the schema.
- Continuous aggregates are not generated. This is a community package, not an official Timescale or Drizzle release.
- `_pg-extras.json` from 0.4.0 still loads. Hypertable keys are added the next time a migration is written.

## 0.4.0

The rest of `CREATE TRIGGER`, for [drizzle-orm#843](https://github.com/drizzle-team/drizzle-orm/issues/843) and the deferrable trigger case in [drizzle-orm#1429](https://github.com/drizzle-team/drizzle-orm/issues/1429).

- `constraint: true`, or `{ deferrable, initially, from }`, emits `CREATE CONSTRAINT TRIGGER`. `initially: "deferred"` requires `deferrable: true`. `from` is the referenced table. Postgres has no `OR REPLACE` for these, so a new or changed constraint trigger is `DROP TRIGGER IF EXISTS` plus create. Its comment is written again when the trigger is replaced.
- `referencing: { oldTable, newTable }` emits `REFERENCING OLD TABLE AS ... NEW TABLE AS ...` on an `AFTER` trigger, for one event, at row or statement level.
- `WHEN` and `UPDATE OF` were already emitted. They are now rejected at declaration when Postgres would reject them: `INSTEAD OF`, a statement `WHEN` that reads `OLD` or `NEW`, an `INSERT` `WHEN` that reads `OLD`, and a `DELETE` `WHEN` that reads `NEW`.
- `INSTEAD OF` accepts a `pgView()`. `BEFORE` and `AFTER` on a view must be `forEach: "statement"`. Materialized views cannot have triggers.
- `enabled: false` appends `ALTER TABLE ... DISABLE TRIGGER`. Turning it back on emits `ENABLE TRIGGER` without recreating the trigger. `CREATE OR REPLACE` enables a trigger, so a definition change that stays disabled emits `DISABLE` again.
- `_pg-extras.json` from 0.3.0 still loads. A trigger comment stored there still clears with `COMMENT ON TRIGGER ... IS NULL`.

## 0.3.0

Comments for the rest of the objects in [drizzle-orm#886](https://github.com/drizzle-team/drizzle-orm/issues/886).

- `withComment` and `commentOn` now cover enums, views, materialized views, `pgFunction` functions, triggers, and extensions.
- `withComment` on an index, unique index, `unique`, `check`, `primaryKey`, or `foreignKey` builder emits `COMMENT ON INDEX` or `COMMENT ON CONSTRAINT`. Put it inside the table extra-config callback.
- Removing a comment emits `COMMENT … IS NULL`. If the object itself was dropped, that statement is omitted.
- The statements are idempotent. A later `drizzle-kit generate` still reports no schema changes.
- `_pg-extras.json` from 0.1.0 and 0.2.0 still loads.

## 0.2.0

Declarative Postgres partitioning, for [drizzle-orm#2854](https://github.com/drizzle-team/drizzle-orm/issues/2854).

- `partitionedTable()` declares a `RANGE`, `LIST`, or `HASH` parent. The table stays in the Drizzle schema. `generate` converts the empty table drizzle-kit created and refuses to run when the table has rows.
- `pgPartition()` creates a child: `FOR VALUES FROM/TO`, `IN`, `WITH (MODULUS, REMAINDER)`, or `DEFAULT`.
- `pgAttachPartition()` and `pgDetachPartition()` attach and detach an existing table.
- Postgres 14 or newer. `generate` and `drizzle-kit migrate` only. `drizzle-kit push` is not supported.
- `_pg-extras.json` from 0.1.0 still loads. Partition keys are added the next time a migration is written.

## 0.1.0

Initial release. Functions, triggers, table and column comments, and extensions, written as drizzle-kit migrations.
