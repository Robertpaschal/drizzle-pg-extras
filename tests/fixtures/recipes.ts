// The schema behind the README's Recipes section. Each block between
// `// recipe:` markers is printed in the README verbatim (with the import
// path rewritten to "drizzle-pg-extras"), and tests/unit/recipes.test.ts
// fails if the two drift apart. tests/integration/recipes.test.ts applies
// this file with drizzle-kit migrate and checks that each recipe behaves as
// the README says.

// recipe: imports
import { bigserial, index, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { pgExtension, pgFunction, pgTrigger, updatedAtTrigger, withComment } from "../../src/index.js";
// end

// recipe: updated-at
export const posts = pgTable("posts", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const postsUpdatedAt = updatedAtTrigger(posts, posts.updatedAt);
// end

// recipe: audit-log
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
// end

// recipe: soft-delete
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
// end

// recipe: comments
export const customers = withComment(pgTable("customers", {
  id: serial("id").primaryKey(),
  email: withComment(text("email").notNull(), "Login email. Unique per workspace."),
  stripeId: withComment(text("stripe_id"), "Stripe customer id, null until first checkout"),
}), "One row per paying account");
// end

// recipe: extension
export const pgTrgm = pgExtension("pg_trgm");

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
}, (t) => [
  index("products_name_trgm_idx").using("gin", t.name.op("gin_trgm_ops")),
]);
// end
