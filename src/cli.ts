import { pendingStatements, generate } from "./generate.js";
import { PgExtrasError } from "./errors.js";
import { loadProject } from "./load.js";
import { count, pull } from "./pull.js";

type CliOptions = {
  config?: string;
  name?: string;
  file?: string;
  url?: string;
  help?: boolean;
};

export async function run(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return 0;
  }
  let options: CliOptions;
  try {
    options = parseArgs(command, rest);
  } catch (error) {
    return fail(error);
  }
  if (options.help) {
    printHelp();
    return 0;
  }
  try {
    if (command === "generate") return await generateCommand(options);
    if (command === "check") return await checkCommand(options);
    if (command === "pull") return await pullCommand(options);
    console.error(`Unknown command "${command}".`);
    printHelp();
    return 1;
  } catch (error) {
    return fail(error);
  }
}

async function generateCommand(options: CliOptions): Promise<number> {
  const project = await loadProject(process.cwd(), options.config);
  const result = generate({
    extras: project.extras,
    out: project.out,
    name: options.name ?? "pg_extras",
    casing: project.casing,
    prefix: project.prefix,
    breakpoints: project.breakpoints,
  });
  if (!result.written) {
    console.log("No changes, nothing to migrate");
    return 0;
  }
  console.log(result.sqlPath);
  console.log(result.downPath);
  return 0;
}

async function checkCommand(options: CliOptions): Promise<number> {
  const project = await loadProject(process.cwd(), options.config);
  const pending = pendingStatements(project.extras, project.out, project.casing);
  if (pending.length === 0) {
    console.log("pg extras are up to date");
    return 0;
  }
  console.error("Definitions changed and have no migration yet:");
  console.error(pending.join("\n\n"));
  return 1;
}

async function pullCommand(options: CliOptions): Promise<number> {
  const cwd = process.cwd();
  const result = await pull({ cwd, config: options.config, file: options.file, url: options.url });
  if (result.file) {
    console.log(`Imported ${count(result)}`);
    console.log(result.file);
    console.log(result.snapshotPath);
  } else {
    console.log("Nothing new to import");
  }
  if (result.alreadyDeclared > 0) console.log(`Left alone, already declared: ${result.alreadyDeclared}`);
  if (result.skipped.length > 0) {
    console.warn(`\nSkipped ${result.skipped.length}. These stay in the database and in your existing migrations:`);
    for (const item of result.skipped) console.warn(`  ${item.label}: ${item.reason}`);
  }
  if (result.notRead.length > 0) {
    console.warn("\npull does not import these. Declare them yourself if you want them managed here:");
    for (const label of result.notRead) console.warn(`  ${label}`);
  }
  if (result.otherSchemas.length > 0) {
    console.warn("\nOther schemas have functions or triggers. Add them to schemaFilter in the drizzle config to read them:");
    for (const other of result.otherSchemas) {
      console.warn(`  ${other.schema} (functions: ${other.functions}, triggers: ${other.triggers})`);
    }
  }
  if (result.pending > 0) {
    console.warn("\nDefinitions you declared before this pull still have no migration. Run drizzle-pg-extras generate.");
  }
  return 0;
}

function parseArgs(command: string, args: readonly string[]): CliOptions {
  const options: CliOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--config" || arg === "-c") {
      const value = args[++i];
      if (!value) throw new PgExtrasError(`${arg} needs a file path`);
      options.config = value;
      continue;
    }
    if (arg === "--name") {
      const value = args[++i];
      if (!value) throw new PgExtrasError("--name needs a migration name");
      options.name = value;
      continue;
    }
    if (arg === "--file" || arg === "--url") {
      const value = args[++i];
      if (!value) throw new PgExtrasError(`${arg} needs a value`);
      if (command !== "pull") throw new PgExtrasError(`${arg} only applies to pull`);
      options[arg === "--file" ? "file" : "url"] = value;
      continue;
    }
    throw new PgExtrasError(`Unknown option ${arg}`);
  }
  return options;
}

function fail(error: unknown): number {
  if (error instanceof PgExtrasError) {
    console.error(error.message);
    return 1;
  }
  console.error(error);
  return 1;
}

function printHelp(): void {
  console.log(`drizzle-pg-extras ${commandList()}

  generate   Write a drizzle-kit migration for functions, triggers, comments, extensions, partitions, and hypertables that changed
  check      Exit 1 when those definitions changed and no migration was written
  pull       Import functions, triggers, and comments from an existing database into a schema file, with no migration to run

  --config, -c <file>   drizzle config. Defaults to drizzle.config.ts
  --name <name>         migration name. Defaults to pg_extras
  --file <file>         pull: file to write. Defaults to pg-extras.ts next to the schema
  --url <url>           pull: database to read. Defaults to dbCredentials in the drizzle config
`);
}

function commandList(): string {
  return "generate | check | pull";
}
