// The schema from the README's first Example block, printed there verbatim
// (with the import path rewritten to "drizzle-pg-extras"). The SQL shown
// under it is what `drizzle-pg-extras generate` writes for this file, and
// tests/unit/example.test.ts fails if the README's code or SQL drift from it.
import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { pgExtension, updatedAtTrigger, withComment } from "../../src/index.js";

export const pgcrypto = pgExtension("pgcrypto");

export const users = withComment(pgTable("users", {
  id: serial("id").primaryKey(),
  email: withComment(text("email").notNull(), "Login email"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}), "Application users");

export const touchUsers = updatedAtTrigger(users, users.updatedAt);
