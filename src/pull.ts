import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getTableColumns, is } from "drizzle-orm";
import { PgTable, isPgEnum, isPgMaterializedView, isPgView, type AnyPgColumn } from "drizzle-orm/pg-core";
import {
  connect,
  readCatalog,
  type Catalog,
  type CatalogClient,
  type CatalogComment,
  type CatalogFunction,
  type CatalogTrigger,
} from "./catalog.js";
import { ColumnCasing } from "./compat.js";
import {
  pgFunction,
  pgTrigger,
  relationIdentity,
  tableIdentity,
  type AnyPgEnum,
  type PgFunctionConfig,
  type PgViewLike,
  type TriggerEvent,
  type TriggerEnabled,
  type TriggerTiming,
} from "./defs.js";
import { diffSnapshots } from "./diff.js";
import { PgExtrasError } from "./errors.js";
import { loadStoredSnapshot } from "./generate.js";
import { extrasSnapshotPath } from "./journal.js";
import { defaultSchemaDir, loadProject, schemaCovers, type LoadedModule, type LoadedProject } from "./load.js";
import { snapshotExtras, type Snapshot } from "./snapshot.js";
import { VERSION } from "./version.js";

export type PullOptions = {
  cwd: string;
  config?: string;
  /** Where to write the definitions. Defaults to `pg-extras.ts` next to the schema. */
  file?: string;
  /** Overrides `dbCredentials` from the drizzle config. */
  url?: string;
  /** Used instead of opening a connection. */
  client?: CatalogClient;
};

export type Skipped = { label: string; reason: string };

export type PullResult = {
  /** Null when there was nothing new to import. */
  file: string | null;
  snapshotPath: string | null;
  functions: number;
  triggers: number;
  comments: number;
  alreadyDeclared: number;
  skipped: Skipped[];
  notRead: string[];
  otherSchemas: Catalog["otherSchemas"];
  /** Definitions declared before the pull that still have no migration. */
  pending: number;
};

/**
 * Read functions, triggers, and comments out of an existing database, write them as declarations
 * next to the schema, and record them in `_pg-extras.json` so the next `generate` has nothing to add.
 */
export async function pull(options: PullOptions): Promise<PullResult> {
  const target = options.file ? path.resolve(options.cwd, options.file) : null;
  const project = await loadProject(options.cwd, options.config, (named) =>
    target ? named === target : path.parse(named).name === "pg-extras",
  );
  const file = target ?? defaultFile(project);
  if (existsSync(file)) {
    throw new PgExtrasError(`${relative(options.cwd, file)} already exists. Pass --file with a new path.`);
  }
  if (!schemaCovers(project.patterns, project.configDir, file)) {
    // Recording definitions the CLI cannot see would make the next generate drop them.
    const next = [...project.patterns, dotted(relative(project.configDir, file))];
    throw new PgExtrasError(
      `${relative(options.cwd, file)} is not covered by schema in ${path.basename(project.configPath)}, so generate would not see it. ` +
        `Nothing was written. Set\n\n  schema: ${JSON.stringify(next)},\n\nthen run pull again.`,
    );
  }

  const stored = loadStoredSnapshot(project.out);
  const before = snapshotExtras(project.extras, project.casing ? { casing: project.casing } : undefined);
  const client = options.client ?? (await open(project, options.url));
  let catalog: Catalog;
  try {
    catalog = await readCatalog(client, project.schemaFilter ?? ["public"]);
  } finally {
    if (!options.client) await client.end();
  }

  const plan = planImport(catalog, project, [before, stored], file);
  const summary = {
    functions: plan.functions,
    triggers: plan.triggers,
    comments: plan.comments,
    alreadyDeclared: plan.alreadyDeclared,
    skipped: plan.skipped,
    notRead: catalog.notRead,
    otherSchemas: catalog.otherSchemas,
  };
  if (plan.source === null) {
    return { file: null, snapshotPath: null, ...summary, pending: diffSnapshots(stored, before).up.length };
  }

  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, plan.source);
  let merged: Snapshot;
  let after: Snapshot;
  try {
    // Read the file back the way generate will, and record what it declares rather than what we meant.
    const reloaded = await loadProject(options.cwd, options.config);
    after = snapshotExtras(reloaded.extras, reloaded.casing ? { casing: reloaded.casing } : undefined);
    merged = recordImported(stored, before, after, plan);
  } catch (error) {
    unlinkSync(file);
    const message = error instanceof Error ? error.message : String(error);
    throw new PgExtrasError(`The imported definitions did not load, so nothing was kept: ${message}`);
  }
  mkdirSync(project.out, { recursive: true });
  const snapshotPath = extrasSnapshotPath(project.out);
  writeFileSync(snapshotPath, `${JSON.stringify(merged, null, 2)}\n`);
  return { file, snapshotPath, ...summary, pending: diffSnapshots(merged, after).up.length };
}

async function open(project: LoadedProject, url: string | undefined): Promise<CatalogClient> {
  const credentials = url ? { url } : project.dbCredentials;
  if (!credentials || ("url" in credentials && !credentials.url)) {
    throw new PgExtrasError(
      `pull needs a database. Set dbCredentials in ${path.basename(project.configPath)} (and the environment variable it reads), or pass --url.`,
    );
  }
  try {
    return await connect(project.configDir, credentials);
  } catch (error) {
    if (error instanceof PgExtrasError) throw error;
    const detail = error as { message?: string; code?: string };
    throw new PgExtrasError(`Could not connect to the database: ${detail.message || detail.code || "unknown error"}`);
  }
}

function defaultFile(project: LoadedProject): string {
  if (project.missing[0]) return project.missing[0];
  const first = project.modules[0]?.file;
  const ext = first ? path.extname(first).replace(/x$/, "") : ".ts";
  return path.join(defaultSchemaDir(project), `pg-extras${ext}`);
}

function recordImported(stored: Snapshot, before: Snapshot, after: Snapshot, plan: ImportPlan): Snapshot {
  const added = <T extends { id: string }>(was: readonly T[], now: readonly T[]) => {
    const known = new Set(was.map((item) => item.id));
    return now.filter((item) => !known.has(item.id));
  };
  const functions = added(before.functions, after.functions);
  const triggers = added(before.triggers, after.triggers);
  const comments = added(before.comments, after.comments);
  if (functions.length !== plan.functions || triggers.length !== plan.triggers || comments.length !== plan.comments) {
    throw new PgExtrasError(
      `expected ${count(plan)}, but the schema now declares ${count({
        functions: functions.length,
        triggers: triggers.length,
        comments: comments.length,
      })} more`,
    );
  }
  const byId = <T extends { id: string }>(items: T[]) => items.sort((a, b) => a.id.localeCompare(b.id));
  return {
    ...stored,
    functions: byId([...stored.functions, ...functions]),
    triggers: byId([...stored.triggers, ...triggers]),
    comments: byId([...stored.comments, ...comments]),
    inventory: mergeInventory(stored.inventory, after.inventory),
  };
}

/** Keep names the stored snapshot knew, so a table dropped since then still reads as dropped. */
function mergeInventory(stored: Snapshot["inventory"], after: Snapshot["inventory"]): Snapshot["inventory"] {
  if (!stored.scanned) return after;
  const union = <T extends { schema: string; name: string; table?: string }>(was: T[], now: T[]): T[] => {
    const key = (item: T) => JSON.stringify([item.schema, item.table ?? null, item.name]);
    const seen = new Set(now.map(key));
    return [...now, ...was.filter((item) => !seen.has(key(item)))].sort((a, b) => key(a).localeCompare(key(b)));
  };
  return {
    scanned: true,
    tables: union(stored.tables, after.tables),
    enums: union(stored.enums, after.enums),
    views: union(stored.views, after.views),
    indexes: union(stored.indexes, after.indexes),
    constraints: union(stored.constraints, after.constraints),
  };
}

export type ImportPlan = {
  source: string | null;
  functions: number;
  triggers: number;
  /** Includes the comments attached to imported functions and triggers. */
  comments: number;
  alreadyDeclared: number;
  skipped: Skipped[];
};

export function planImport(
  catalog: Catalog,
  project: Pick<LoadedProject, "modules" | "casing">,
  known: readonly Snapshot[],
  file: string,
): ImportPlan {
  const skipped: Skipped[] = [];
  const names = new NameAllocator(new Set(project.modules.flatMap((module) => Object.keys(module.named))));
  const schema = new SchemaIndex(project, file, names);
  const helpers = new Set<string>();
  const blocks: string[] = [];
  let alreadyDeclared = 0;
  let comments = 0;

  const commented = (expression: string, comment: string | null) => {
    if (comment === null || comment.trim() === "") return expression;
    helpers.add("withComment");
    comments += 1;
    return `withComment(${expression}, ${stringLiteral(comment.trim())})`;
  };

  const functionNames = new Map<string, string>();
  let functions = 0;
  for (const fn of catalog.functions) {
    // Compared by argument count: the declaration may spell a type differently from the catalog.
    if (known.some((snap) => snap.functions.some((item) => item.schema === fn.schema && item.name === fn.name && item.args.length === fn.argTypes.length))) {
      alreadyDeclared += 1;
      continue;
    }
    const read = readFunction(fn);
    if ("reason" in read) {
      skipped.push({ label: `function ${fn.label}`, reason: read.reason });
      continue;
    }
    const name = names.take(camelCase(fn.name), "Fn");
    if (fn.argTypes.length === 0) functionNames.set(`${fn.schema}.${fn.name}`, name);
    helpers.add("pgFunction");
    functions += 1;
    blocks.push(`export const ${name} = ${commented(`pgFunction(${stringLiteral(fn.name)}, ${functionSource(read.config)})`, fn.comment)};`);
  }

  let triggers = 0;
  for (const trigger of catalog.triggers) {
    const label = `trigger ${trigger.name} on ${trigger.schema}.${trigger.table}`;
    if (known.some((snap) => snap.triggers.some((item) => item.schema === trigger.schema && item.table === trigger.table && item.name === trigger.name))) {
      alreadyDeclared += 1;
      continue;
    }
    const read = readTrigger(trigger);
    if ("reason" in read) {
      skipped.push({ label, reason: read.reason });
      continue;
    }
    const own = camelCase(trigger.name);
    const owner = camelCase(trigger.table);
    const name = names.take(own.toLowerCase().startsWith(owner.toLowerCase()) ? own : camelCase(`${trigger.table}_${trigger.name}`), "Trigger");
    helpers.add("pgTrigger");
    triggers += 1;
    const source = triggerSource(read.fields, {
      table: schema.relation(trigger.schema, trigger.table) ?? relationSource(trigger.schema, trigger.table),
      from: trigger.fromTable ? (schema.table(trigger.fromSchema!, trigger.fromTable) ?? relationSource(trigger.fromSchema!, trigger.fromTable)) : null,
      function: functionNames.get(`${trigger.functionSchema}.${trigger.functionName}`) ?? relationSource(trigger.functionSchema, trigger.functionName),
    });
    blocks.push(`export const ${name} = ${commented(`pgTrigger(${stringLiteral(trigger.name)}, ${source})`, trigger.comment)};`);
  }

  const commentLines: string[] = [];
  for (const comment of catalog.comments) {
    if (comment.text.trim() === "") continue;
    if (known.some((snap) => snap.comments.some((item) => sameCommentTarget(item, comment)))) {
      alreadyDeclared += 1;
      continue;
    }
    const target = schema.commentTarget(comment);
    if ("reason" in target) {
      skipped.push({ label: `comment on ${comment.label}`, reason: target.reason });
      continue;
    }
    commentLines.push(`  commentOn(${target.source}, ${stringLiteral(comment.text.trim())}),`);
  }
  if (commentLines.length > 0) {
    helpers.add("commentOn");
    comments += commentLines.length;
    blocks.push(`export const ${names.take("comments", "List")} = [\n${commentLines.join("\n")}\n];`);
  }

  if (blocks.length === 0) return { source: null, functions, triggers, comments, alreadyDeclared, skipped };
  const header = [
    `// Imported from the database by drizzle-pg-extras ${VERSION}. Edit it like any other schema file.`,
    `import { ${[...helpers].sort().join(", ")} } from "drizzle-pg-extras";`,
    ...schema.imports(),
  ];
  return { source: `${header.join("\n")}\n\n${blocks.join("\n\n")}\n`, functions, triggers, comments, alreadyDeclared, skipped };
}

function sameCommentTarget(item: Snapshot["comments"][number], comment: CatalogComment): boolean {
  if (item.kind !== comment.kind || item.schema !== comment.schema) return false;
  return comment.kind === "column" ? item.relation === comment.name && item.column === comment.column : item.name === comment.name;
}

const VOLATILITY = { i: "immutable", s: "stable", v: "volatile" } as const;

function readFunction(fn: CatalogFunction): { config: PgFunctionConfig } | { reason: string } {
  if (fn.kind === "p") return { reason: "procedures are not supported" };
  if (fn.kind !== "f") return { reason: "aggregate and window functions are not supported" };
  if (fn.language !== "plpgsql" && fn.language !== "sql") return { reason: `language ${fn.language} is not supported` };
  if (fn.sqlBody) return { reason: "its body is SQL-standard (BEGIN ATOMIC or RETURN), not a string" };
  if (fn.argModes?.some((mode) => mode === "t")) return { reason: "RETURNS TABLE is not supported" };
  if (fn.argModes?.some((mode) => mode !== "i")) return { reason: "OUT, INOUT, and VARIADIC arguments are not supported" };
  const settings = fn.config ?? [];
  const other = settings.filter((setting) => !setting.startsWith("search_path="));
  if (other.length > 0) return { reason: `it sets ${other.map((setting) => setting.split("=")[0]).join(", ")}, which pgFunction() cannot declare` };
  const extra = [
    fn.parallel === "s" ? "PARALLEL SAFE" : fn.parallel === "r" ? "PARALLEL RESTRICTED" : null,
    fn.leakproof ? "LEAKPROOF" : null,
    fn.cost !== 100 ? `COST ${fn.cost}` : null,
    fn.returnsSet && fn.rows !== 1000 ? `ROWS ${fn.rows}` : null,
    fn.support ? "SUPPORT" : null,
  ].filter((item) => item !== null);
  if (extra.length > 0) return { reason: `it is ${extra.join(", ")}, which pgFunction() cannot declare` };

  const searchPath = settings.find((setting) => setting.startsWith("search_path="));
  const config: PgFunctionConfig = {
    ...(fn.schema === "public" ? {} : { schema: fn.schema }),
    ...(fn.argTypes.length === 0
      ? {}
      : {
          args: fn.argTypes.map((type, i) => ({
            ...(fn.argNames?.[i] ? { name: fn.argNames[i] } : {}),
            type,
            ...(fn.argDefaults[i] !== null && fn.argDefaults[i] !== undefined ? { default: fn.argDefaults[i]! } : {}),
          })),
        }),
    returns: fn.returns ?? "void",
    ...(fn.language === "sql" ? { language: "sql" as const } : {}),
    ...(fn.volatility === "v" ? {} : { volatility: VOLATILITY[fn.volatility as "i" | "s"] }),
    ...(fn.strict ? { strict: true } : {}),
    ...(fn.definer ? { security: "definer" as const } : {}),
    ...(searchPath === undefined ? {} : { searchPath: splitIdentifiers(searchPath.slice("search_path=".length)) }),
    body: fn.source.replace(/^\n+/, "").replace(/\s+$/, ""),
  };
  return validated(() => pgFunction(fn.name, config), { config });
}

type TriggerFields = {
  timing: TriggerTiming;
  events: TriggerEvent[];
  forEach: "row" | "statement";
  columns: string[];
  when: string | null;
  args: string[];
  constraint: { deferrable: boolean; deferred: boolean } | null;
  oldTable: string | null;
  newTable: string | null;
  enabled: TriggerEnabled;
};

/** `pg_trigger.tgenabled`. */
const ENABLED: Record<string, TriggerEnabled> = { O: true, D: false, A: "always", R: "replica" };

function readTrigger(trigger: CatalogTrigger): { fields: TriggerFields } | { reason: string } {
  const has = (bit: number) => (trigger.type & bit) !== 0;
  const fields: TriggerFields = {
    timing: has(64) ? "instead of" : has(2) ? "before" : "after",
    events: [
      ...(has(4) ? (["insert"] as const) : []),
      ...(has(16) ? (["update"] as const) : []),
      ...(has(8) ? (["delete"] as const) : []),
      ...(has(32) ? (["truncate"] as const) : []),
    ],
    forEach: has(1) ? "row" : "statement",
    columns: trigger.columns,
    when: whenClause(trigger.definition),
    args: splitTriggerArgs(trigger.argsHex),
    constraint: trigger.constraint ? { deferrable: trigger.deferrable, deferred: trigger.initiallyDeferred } : null,
    oldTable: trigger.oldTable,
    newTable: trigger.newTable,
    enabled: ENABLED[trigger.enabled] ?? true,
  };
  return validated(
    () =>
      pgTrigger(trigger.name, {
        table: { name: trigger.table, schema: trigger.schema },
        timing: fields.timing,
        events: fields.events,
        forEach: fields.forEach,
        columns: fields.columns,
        when: fields.when ?? undefined,
        args: fields.args,
        constraint: fields.constraint ? { deferrable: fields.constraint.deferrable, initially: fields.constraint.deferred ? "deferred" : "immediate" } : undefined,
        referencing: fields.oldTable || fields.newTable ? { oldTable: fields.oldTable ?? undefined, newTable: fields.newTable ?? undefined } : undefined,
        enabled: fields.enabled,
        function: { name: trigger.functionName, schema: trigger.functionSchema },
      }),
    { fields },
  );
}

/** Let the same checks that guard a hand-written declaration decide whether this one can be imported. */
function validated<T>(declare: () => unknown, value: T): T | { reason: string } {
  try {
    declare();
    return value;
  } catch (error) {
    if (error instanceof PgExtrasError) return { reason: error.message };
    throw error;
  }
}

/** `pg_get_expr` cannot print an expression that reads both OLD and NEW, so take it from the definition. */
export function whenClause(definition: string): string | null {
  // Blank out quoted text, so names, strings, and arguments cannot look like the clause itself.
  const bare = definition.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (quoted) => "_".repeat(quoted.length));
  const start = / FOR EACH (?:ROW|STATEMENT) WHEN \(/.exec(bare);
  if (!start) return null;
  const from = start.index + start[0].length;
  let depth = 1;
  for (let i = from; i < bare.length; i += 1) {
    if (bare[i] === "(") depth += 1;
    else if (bare[i] === ")") depth -= 1;
    if (depth === 0) return definition.slice(from, i);
  }
  throw new PgExtrasError(`could not read the WHEN condition in: ${definition}`);
}

/** `tgargs` holds each argument followed by a zero byte. */
function splitTriggerArgs(hex: string): string[] {
  if (hex.length === 0) return [];
  return Buffer.from(hex, "hex").toString("utf8").split("\0").slice(0, -1);
}

/** Split a stored `search_path`, such as `public, "My Schema", ""`. */
function splitIdentifiers(value: string): string[] {
  const parts = value.match(/"(?:[^"]|"")*"|[^,\s]+/g) ?? [];
  return parts
    .map((part) => (part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part))
    .filter((part) => part.length > 0);
}

function functionSource(config: PgFunctionConfig): string {
  const lines: string[] = [];
  if (config.schema) lines.push(`schema: ${stringLiteral(config.schema)}`);
  if (config.args) {
    const args = config.args.map((arg) => {
      const fields = [
        ...(arg.name ? [`name: ${stringLiteral(arg.name)}`] : []),
        `type: ${stringLiteral(arg.type as string)}`,
        ...(arg.default === undefined ? [] : [`default: ${stringLiteral(arg.default)}`]),
      ];
      return `{ ${fields.join(", ")} }`;
    });
    lines.push(args.length === 1 ? `args: [${args[0]}]` : `args: [\n    ${args.join(",\n    ")},\n  ]`);
  }
  lines.push(`returns: ${stringLiteral(config.returns as string)}`);
  if (config.language) lines.push(`language: ${stringLiteral(config.language)}`);
  if (config.volatility) lines.push(`volatility: ${stringLiteral(config.volatility)}`);
  if (config.strict) lines.push("strict: true");
  if (config.security) lines.push(`security: ${stringLiteral(config.security)}`);
  if (config.searchPath) lines.push(`searchPath: [${config.searchPath.map(stringLiteral).join(", ")}]`);
  lines.push(`body: ${stringLiteral(config.body as string)}`);
  return `{\n  ${lines.join(",\n  ")},\n}`;
}

function triggerSource(fields: TriggerFields, refs: { table: string; from: string | null; function: string }): string {
  const lines = [`table: ${refs.table}`, `timing: ${stringLiteral(fields.timing)}`, `events: ${JSON.stringify(fields.events).replaceAll(",", ", ")}`];
  if (fields.forEach === "statement") lines.push('forEach: "statement"');
  if (fields.columns.length > 0) lines.push(`columns: [${fields.columns.map((column) => stringLiteral(column)).join(", ")}]`);
  if (fields.constraint) {
    const parts = [
      ...(fields.constraint.deferrable ? ["deferrable: true"] : []),
      ...(fields.constraint.deferred ? ['initially: "deferred"'] : []),
      ...(refs.from ? [`from: ${refs.from}`] : []),
    ];
    lines.push(`constraint: ${parts.length > 0 ? `{ ${parts.join(", ")} }` : "true"}`);
  }
  if (fields.oldTable || fields.newTable) {
    const parts = [
      ...(fields.oldTable ? [`oldTable: ${stringLiteral(fields.oldTable)}`] : []),
      ...(fields.newTable ? [`newTable: ${stringLiteral(fields.newTable)}`] : []),
    ];
    lines.push(`referencing: { ${parts.join(", ")} }`);
  }
  if (fields.when) lines.push(`when: ${stringLiteral(fields.when)}`);
  lines.push(`function: ${refs.function}`);
  if (fields.args.length > 0) lines.push(`args: [${fields.args.map((arg) => stringLiteral(arg)).join(", ")}]`);
  if (fields.enabled !== true) lines.push(`enabled: ${JSON.stringify(fields.enabled)}`);
  return `{\n  ${lines.join(",\n  ")},\n}`;
}

function relationSource(schema: string, name: string): string {
  return schema === "public" ? `{ name: ${stringLiteral(name)} }` : `{ name: ${stringLiteral(name)}, schema: ${stringLiteral(schema)} }`;
}

/** A template literal when the text has line breaks, so function bodies stay readable. */
export function stringLiteral(text: string): string {
  if (!text.includes("\n")) return JSON.stringify(text);
  // A template literal turns a raw CRLF into LF, so carriage returns are written as escapes.
  const escaped = text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${").replaceAll("\r", "\\r");
  return `\`${escaped}\``;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const RESERVED = new Set(
  "arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof undefined var void while with yield".split(" "),
);

export function camelCase(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter((word) => word.length > 0);
  const joined = words
    .map((word) => (word === word.toUpperCase() ? word.toLowerCase() : word))
    .map((word, i) => (i === 0 ? word[0]!.toLowerCase() : word[0]!.toUpperCase()) + word.slice(1))
    .join("");
  if (joined === "") return "extra";
  return /^[0-9]/.test(joined) ? `_${joined}` : joined;
}

class NameAllocator {
  private readonly used = new Set<string>(["pgFunction", "pgTrigger", "withComment", "commentOn"]);

  /** `theirs` are the names the schema files already export, which an `export *` index would clash with. */
  constructor(private readonly theirs: ReadonlySet<string>) {}

  /** The name itself, then with the suffix, then numbered. */
  take(name: string, suffix: string, imported = false): string {
    for (let n = 0; ; n += 1) {
      const candidate = n === 0 ? name : `${name}${suffix}${n === 1 ? "" : n}`;
      const clashes = this.theirs.has(candidate) && !(imported && n === 0);
      if (!clashes && !this.used.has(candidate) && !RESERVED.has(candidate)) {
        this.used.add(candidate);
        return candidate;
      }
    }
  }
}

type Export = { file: string; exportName: string; value: unknown };

/** Finds the user's own exports for a table, view, or enum, and collects the imports the new file needs. */
class SchemaIndex {
  private readonly exports = new Map<string, Export>();
  private readonly imported = new Map<string, { file: string; exportName: string; local: string }>();
  private readonly casing: ColumnCasing;
  private readonly extension: string;

  constructor(
    project: Pick<LoadedProject, "modules" | "casing">,
    private readonly target: string,
    private readonly names: NameAllocator,
  ) {
    this.casing = new ColumnCasing(project.casing);
    this.extension = importExtension(project.modules);
    // The file that defines a table over an index that re-exports it.
    const ordered = [...project.modules].sort((a, b) => Number(isIndexFile(a.file)) - Number(isIndexFile(b.file)));
    for (const module of ordered) {
      for (const [exportName, value] of Object.entries(module.named)) {
        const key = exportKey(value);
        if (key && IDENTIFIER.test(exportName) && !this.exports.has(key)) {
          this.exports.set(key, { file: module.file, exportName, value });
        }
      }
    }
  }

  table(schema: string, name: string): string | null {
    return this.reference(`table ${schema}.${name}`);
  }

  relation(schema: string, name: string): string | null {
    return this.table(schema, name) ?? this.reference(`view ${schema}.${name}`);
  }

  commentTarget(comment: CatalogComment): { source: string } | { reason: string } {
    if (comment.kind === "other") return { reason: otherCommentReason(comment.label) };
    const missing = { reason: "not exported from the Drizzle schema" };
    if (comment.kind === "column") {
      const table = this.exports.get(`table ${comment.schema}.${comment.name}`);
      if (!table) return missing;
      const columns = Object.entries(getTableColumns(table.value as PgTable)) as [string, AnyPgColumn][];
      const key = columns.find(([, column]) => this.casing.getColumnCasing(column) === comment.column)?.[0];
      if (!key) return { reason: "the Drizzle table has no such column" };
      const local = this.table(comment.schema, comment.name)!;
      return { source: IDENTIFIER.test(key) ? `${local}.${key}` : `${local}[${JSON.stringify(key)}]` };
    }
    const prefix = comment.kind === "materializedView" ? "materializedView" : comment.kind;
    const source = this.reference(`${prefix} ${comment.schema}.${comment.name}`);
    return source ? { source } : missing;
  }

  imports(): string[] {
    const byFile = new Map<string, string[]>();
    for (const { file, exportName, local } of this.imported.values()) {
      const specifier = importPath(this.target, file, this.extension);
      const list = byFile.get(specifier) ?? [];
      list.push(exportName === local ? local : `${exportName} as ${local}`);
      byFile.set(specifier, list);
    }
    return [...byFile].sort(([a], [b]) => a.localeCompare(b)).map(([specifier, list]) => `import { ${list.sort().join(", ")} } from ${JSON.stringify(specifier)};`);
  }

  private reference(key: string): string | null {
    const done = this.imported.get(key);
    if (done) return done.local;
    const found = this.exports.get(key);
    if (!found) return null;
    const local = this.names.take(found.exportName, "Table", true);
    this.imported.set(key, { file: found.file, exportName: found.exportName, local });
    return local;
  }
}

function exportKey(value: unknown): string | null {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return null;
  if (is(value, PgTable)) {
    const identity = tableIdentity(value);
    return `table ${identity.schema}.${identity.name}`;
  }
  if (isPgEnum(value)) {
    const enumObject = value as AnyPgEnum;
    return `enum ${enumObject.schema ?? "public"}.${enumObject.enumName}`;
  }
  if (isPgView(value) || isPgMaterializedView(value)) {
    const identity = relationIdentity(value as PgViewLike);
    return `${identity.kind} ${identity.schema}.${identity.name}`;
  }
  return null;
}

function otherCommentReason(label: string): string {
  if (label.startsWith("index ") || label.startsWith("constraint ")) return "wrap its builder with withComment() in the table's extra config";
  if (label.startsWith("column ")) return "comments on view columns are not imported";
  return "this kind of comment is not supported";
}

function isIndexFile(file: string): boolean {
  return /^index\.[cm]?[jt]sx?$/.test(path.basename(file));
}

/** Follow the schema's own relative imports: `./users`, `./users.js`, or `./users.ts`. */
function importExtension(modules: readonly LoadedModule[]): string {
  for (const module of modules) {
    for (const match of readFileSync(module.file, "utf8").matchAll(/from\s+["']\.{1,2}\/[^"']*?(\.[cm]?[jt]s)?["']/g)) {
      return match[1] ? (match[1].includes("t") ? "source" : "js") : "none";
    }
  }
  return "none";
}

function importPath(from: string, to: string, extension: string): string {
  const spec = dotted(relative(path.dirname(from), to));
  const ext = path.extname(spec);
  const bare = spec.slice(0, -ext.length);
  if (extension === "source") return spec;
  if (extension === "js") return `${bare}${ext.replace("t", "j").replace("x", "")}`;
  // Node resolves an extensionless path to .js or .ts, not to .mts or .cts.
  return ext === ".mts" || ext === ".cts" || ext === ".mjs" || ext === ".cjs" ? spec : bare;
}

function relative(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/") || ".";
}

function dotted(file: string): string {
  return file.startsWith(".") ? file : `./${file}`;
}

export function count(counts: { functions: number; triggers: number; comments: number }): string {
  const part = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  return `${part(counts.functions, "function")}, ${part(counts.triggers, "trigger")}, and ${part(counts.comments, "comment")}`;
}
