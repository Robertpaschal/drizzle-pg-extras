import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PgExtrasError } from "./errors.js";
import { quoteLiteral } from "./quote.js";

/** Runs one statement and returns its rows. Every catalog query selects a single JSON text column. */
export type CatalogClient = {
  query(text: string): Promise<{ data?: unknown }[]>;
  end(): Promise<void>;
};

export type CatalogFunction = {
  schema: string;
  name: string;
  label: string;
  kind: string;
  language: string;
  volatility: string;
  definer: boolean;
  strict: boolean;
  leakproof: boolean;
  parallel: string;
  cost: number;
  rows: number;
  returnsSet: boolean;
  source: string;
  sqlBody: boolean;
  support: boolean;
  config: string[] | null;
  argModes: string[] | null;
  argNames: string[] | null;
  argTypes: string[];
  argDefaults: (string | null)[];
  returns: string | null;
  comment: string | null;
};

export type CatalogTrigger = {
  schema: string;
  table: string;
  relkind: string;
  name: string;
  type: number;
  enabled: string;
  columns: string[];
  definition: string;
  functionSchema: string;
  functionName: string;
  argsHex: string;
  constraint: boolean;
  deferrable: boolean;
  initiallyDeferred: boolean;
  fromSchema: string | null;
  fromTable: string | null;
  oldTable: string | null;
  newTable: string | null;
  comment: string | null;
};

export type CatalogComment = {
  kind: "table" | "column" | "view" | "materializedView" | "enum" | "other";
  schema: string;
  name: string;
  column: string | null;
  label: string;
  text: string;
};

export type Catalog = {
  functions: CatalogFunction[];
  triggers: CatalogTrigger[];
  comments: CatalogComment[];
  /** Objects this package can declare, or that belong next to triggers, that `pull` does not read. */
  notRead: string[];
  /** Other schemas that hold functions or triggers, with a count of each. */
  otherSchemas: { schema: string; functions: number; triggers: number }[];
};

const SYSTEM_SCHEMAS = `n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'drizzle') AND n.nspname !~ '^_?timescaledb_'`;

function notFromExtension(classid: string, oid: string): string {
  return `NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = '${classid}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`;
}

/** Read functions, triggers, and comments. Nothing is written: the transaction is READ ONLY. */
export async function readCatalog(client: CatalogClient, schemaFilter: readonly string[]): Promise<Catalog> {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    // An empty search_path makes Postgres print every name outside pg_catalog with its schema.
    await client.query("SET LOCAL search_path TO ''");
    const names = await rows<{ name: string }>(client, `SELECT n.nspname AS name FROM pg_namespace n WHERE ${SYSTEM_SCHEMAS} ORDER BY 1`);
    const selected = names.map((row) => row.name).filter((name) => matchesFilter(name, schemaFilter));
    const list = selected.length > 0 ? selected.map((name) => quoteLiteral(name)).join(", ") : "NULL";
    const inSchemas = `n.nspname IN (${list})`;
    return {
      functions: await rows(client, functionsQuery(inSchemas)),
      triggers: await rows(client, triggersQuery(inSchemas)),
      comments: await rows(client, commentsQuery(inSchemas)),
      notRead: (await rows<{ label: string }>(client, notReadQuery(inSchemas))).map((row) => row.label),
      otherSchemas: (
        await rows<{ schema: string; functions: number; triggers: number }>(client, otherSchemasQuery())
      ).filter((row) => !selected.includes(row.schema)),
    };
  } finally {
    await client.query("ROLLBACK");
  }
}

async function rows<T>(client: CatalogClient, query: string): Promise<T[]> {
  const result = await client.query(`SELECT coalesce(json_agg(q), '[]')::text AS data FROM (${query}) q`);
  return JSON.parse(String(result[0]?.data ?? "[]")) as T[];
}

function functionsQuery(inSchemas: string): string {
  return `
SELECT n.nspname AS schema, p.proname AS name,
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS label,
  p.prokind AS kind, l.lanname AS language, p.provolatile AS volatility, p.prosecdef AS definer,
  p.proisstrict AS strict, p.proleakproof AS leakproof, p.proparallel AS parallel,
  p.procost AS cost, p.prorows AS rows, p.proretset AS "returnsSet", p.prosrc AS source,
  p.prosqlbody IS NOT NULL AS "sqlBody", p.prosupport <> 0 AS support, p.proconfig AS config,
  p.proargmodes::text[] AS "argModes", p.proargnames AS "argNames",
  ARRAY(SELECT format_type(a.type, NULL) FROM unnest(p.proargtypes) WITH ORDINALITY AS a(type, i) ORDER BY a.i) AS "argTypes",
  ARRAY(SELECT pg_get_function_arg_default(p.oid, i::int) FROM generate_series(1, p.pronargs) AS i ORDER BY i) AS "argDefaults",
  pg_get_function_result(p.oid) AS returns, obj_description(p.oid, 'pg_proc') AS comment
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
WHERE ${inSchemas} AND ${notFromExtension("pg_proc", "p.oid")}
ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)`;
}

function triggersQuery(inSchemas: string): string {
  // tgparentid is set on the copies Postgres makes for partitions. The parent's trigger is the one to declare.
  return `
SELECT n.nspname AS schema, c.relname AS "table", c.relkind AS relkind, t.tgname AS name, t.tgtype AS type,
  t.tgenabled AS enabled,
  ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::int2[]) ORDER BY a.attname) AS columns,
  pg_get_triggerdef(t.oid) AS definition, fn.nspname AS "functionSchema", p.proname AS "functionName",
  encode(t.tgargs, 'hex') AS "argsHex", t.tgconstraint <> 0 AS "constraint", t.tgdeferrable AS deferrable,
  t.tginitdeferred AS "initiallyDeferred", rn.nspname AS "fromSchema", rc.relname AS "fromTable",
  t.tgoldtable AS "oldTable", t.tgnewtable AS "newTable", obj_description(t.oid, 'pg_trigger') AS comment
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace fn ON fn.oid = p.pronamespace
  LEFT JOIN pg_class rc ON rc.oid = t.tgconstrrelid LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
WHERE ${inSchemas} AND NOT t.tgisinternal AND t.tgparentid = 0
  AND ${notFromExtension("pg_trigger", "t.oid")} AND ${notFromExtension("pg_class", "c.oid")}
ORDER BY n.nspname, c.relname, t.tgname`;
}

function commentsQuery(inSchemas: string): string {
  // Function and trigger comments travel with their objects.
  return `
SELECT CASE WHEN d.objsubid > 0 AND c.relkind IN ('r', 'p') THEN 'column'
    WHEN d.objsubid = 0 AND c.relkind IN ('r', 'p') THEN 'table'
    WHEN d.objsubid = 0 AND c.relkind = 'v' THEN 'view'
    WHEN d.objsubid = 0 AND c.relkind = 'm' THEN 'materializedView'
    ELSE 'other' END AS kind,
  n.nspname AS schema, c.relname AS name, a.attname AS "column", d.description AS text,
  CASE WHEN d.objsubid > 0 THEN 'column ' WHEN c.relkind IN ('i', 'I') THEN 'index ' WHEN c.relkind = 'S' THEN 'sequence '
    WHEN c.relkind = 'v' THEN 'view ' WHEN c.relkind = 'm' THEN 'materialized view ' ELSE 'table ' END
    || n.nspname || '.' || c.relname || coalesce('.' || a.attname, '') AS label
FROM pg_description d JOIN pg_class c ON c.oid = d.objoid JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attribute a ON d.objsubid > 0 AND a.attrelid = c.oid AND a.attnum = d.objsubid
WHERE d.classoid = 'pg_class'::regclass AND ${inSchemas} AND ${notFromExtension("pg_class", "c.oid")}
UNION ALL
SELECT CASE WHEN t.typtype = 'e' THEN 'enum' ELSE 'other' END, n.nspname, t.typname, NULL, d.description,
  CASE WHEN t.typtype = 'e' THEN 'enum ' WHEN t.typtype = 'd' THEN 'domain ' ELSE 'type ' END || n.nspname || '.' || t.typname
FROM pg_description d JOIN pg_type t ON t.oid = d.objoid JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE d.classoid = 'pg_type'::regclass AND ${inSchemas} AND ${notFromExtension("pg_type", "t.oid")}
UNION ALL
SELECT 'other', n.nspname, k.conname, NULL, d.description, 'constraint ' || k.conname || ' on ' || n.nspname || '.' || c.relname
FROM pg_description d JOIN pg_constraint k ON k.oid = d.objoid JOIN pg_class c ON c.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE d.classoid = 'pg_constraint'::regclass AND ${inSchemas} AND ${notFromExtension("pg_class", "c.oid")}
UNION ALL
SELECT 'other', n.nspname, p.polname, NULL, d.description, 'policy ' || p.polname || ' on ' || n.nspname || '.' || c.relname
FROM pg_description d JOIN pg_policy p ON p.oid = d.objoid JOIN pg_class c ON c.oid = p.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE d.classoid = 'pg_policy'::regclass AND ${inSchemas}
ORDER BY 2, 3, 4 NULLS FIRST`;
}

function notReadQuery(inSchemas: string): string {
  return `
SELECT 'extension ' || e.extname AS label FROM pg_extension e WHERE e.extname <> 'plpgsql'
UNION ALL
SELECT 'partitioned table ' || n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'p' AND NOT c.relispartition AND ${inSchemas}
UNION ALL
SELECT 'event trigger ' || e.evtname FROM pg_event_trigger e JOIN pg_proc p ON p.oid = e.evtfoid
  JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE ${inSchemas} AND ${notFromExtension("pg_event_trigger", "e.oid")}
ORDER BY 1`;
}

function otherSchemasQuery(): string {
  return `
SELECT * FROM (
  SELECT n.nspname AS schema,
    (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = n.oid AND ${notFromExtension("pg_proc", "p.oid")})::int AS functions,
    (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = n.oid AND NOT t.tgisinternal AND t.tgparentid = 0 AND ${notFromExtension("pg_class", "c.oid")})::int AS triggers
  FROM pg_namespace n WHERE ${SYSTEM_SCHEMAS}
) s WHERE s.functions > 0 OR s.triggers > 0 ORDER BY s.schema`;
}

/** Same shapes as drizzle-kit's `schemaFilter`: exact names, `*` globs, and `!` to leave a name out. */
export function matchesFilter(name: string, filter: readonly string[]): boolean {
  const matches = (pattern: string) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(name);
  const excluded = filter.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  const included = filter.filter((pattern) => !pattern.startsWith("!"));
  return (included.length === 0 || included.some(matches)) && !excluded.some(matches);
}

type PgModule = {
  Client: new (config: { connectionString?: string } & Record<string, unknown>) => {
    connect(): Promise<unknown>;
    query(text: string): Promise<{ rows: { data?: unknown }[] }>;
    end(): Promise<void>;
  };
};

type PostgresModule = (
  options: string | Record<string, unknown>,
  extra?: Record<string, unknown>,
) => { unsafe(text: string): Promise<{ data?: unknown }[]>; end(): Promise<void> };

export type Credentials = { url: string } | Record<string, unknown>;

/** Connect with the driver the project already has, the way drizzle-kit does: `pg`, then `postgres`. */
export async function connect(projectDir: string, credentials: Credentials): Promise<CatalogClient> {
  const pg = await importFrom<PgModule>(projectDir, "pg");
  if (pg) {
    const client = new pg.Client("url" in credentials ? { connectionString: String(credentials.url) } : { ...credentials });
    await client.connect();
    return { query: async (text) => (await client.query(text)).rows, end: () => client.end() };
  }
  const postgres = await importFrom<PostgresModule>(projectDir, "postgres");
  if (postgres) {
    // One connection, so BEGIN and the queries after it share a session.
    const extra = { max: 1, onnotice: () => {} };
    const sql = "url" in credentials ? postgres(String(credentials.url), extra) : postgres({ ...credentials, ...extra });
    return { query: async (text) => [...(await sql.unsafe(text))], end: () => sql.end() };
  }
  throw new PgExtrasError('pull needs a Postgres driver. Install "pg" or "postgres" in this project.');
}

async function importFrom<T>(projectDir: string, name: string): Promise<T | null> {
  let resolved: string;
  try {
    resolved = createRequire(path.join(projectDir, "noop.js")).resolve(name);
  } catch {
    return null;
  }
  const imported = (await import(pathToFileURL(resolved).href)) as { default?: T };
  return imported.default ?? (imported as T);
}
