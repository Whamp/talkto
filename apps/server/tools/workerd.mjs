// Build a self-hosted TalkTo for workerd, Cloudflare's open-source Workers runtime, which runs a
// cluster of instances on one object store bucket. Run from the repository root after
// `pnpm build:selfhost`:
//
//   pnpm workerd build DIR
//
// It writes two projects that `workerd serve --experimental` runs as they are:
//
//   DIR/talkto   TalkTo, bundled by Wrangler, with the dashboard's files and its settings.
//   DIR/migrate  A Worker with the same name and D1 database. workerd applies no D1 migrations,
//                so `GET /migrate` applies the pending files of migrations_dir, recorded in
//                d1_migrations as Wrangler records them. `POST /execute` runs the SQL in the body
//                in one transaction, for example to import a database.
//
// Serve migrate as the cluster's only instance, call it, stop it, then serve talkto.
//
// It reads the same environment variables as `pnpm selfhost:config` (with Better Auth), plus the
// values Cloudflare keeps as Worker secrets. workerd has no secret store for plain variables, so
// DIR/talkto/wrangler.json holds the secrets: it is written with mode 600.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { experimental_readRawConfig } from "wrangler";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const server = here("..");
const selfhost = join(server, "wrangler.selfhost.jsonc");

const [command, target] = process.argv.slice(2);
if (command !== "build" || !target) {
  console.error("Usage: pnpm workerd build DIR");
  process.exit(2);
}
if (process.env.TALKTO_AUTH_PROVIDER?.trim() !== "better-auth") {
  console.error(
    "workerd needs TALKTO_AUTH_PROVIDER=better-auth: Cloudflare Access and WorkOS need Cloudflare.",
  );
  process.exit(1);
}
if (!process.env.BETTER_AUTH_SECRET?.trim()) {
  console.error("Not set: BETTER_AUTH_SECRET.");
  process.exit(1);
}
const built = join(server, "../web/dist");
try {
  readdirSync(built);
} catch {
  console.error("Build the dashboard first: pnpm build:selfhost");
  process.exit(1);
}

// The Cloudflare account and D1 database IDs mean nothing to workerd; the template still wants them.
const generated = spawnSync(process.execPath, [here("selfhost-config.mjs")], {
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    ...process.env,
    CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
    TALKTO_D1_DATABASE_ID: "00000000-0000-4000-8000-000000000000",
  },
});
if (generated.status !== 0) process.exit(generated.status ?? 1);

const out = resolve(target);
const talkto = join(out, "talkto");
const migrate = join(out, "migrate");
rmSync(out, { recursive: true, force: true });
mkdirSync(migrate, { recursive: true });

// Wrangler bundles the Worker as it would for Cloudflare, with the project's module rules.
let bundled;
let config;
try {
  bundled = spawnSync(
    join(server, "node_modules/.bin/wrangler"),
    ["deploy", "--dry-run", "--outdir", talkto, "--config", selfhost],
    { cwd: server, stdio: ["ignore", "ignore", "inherit"] },
  );
  config = experimental_readRawConfig({ config: selfhost }).rawConfig;
} finally {
  rmSync(selfhost);
}
if (bundled.status !== 0) process.exit(bundled.status ?? 1);
// Wrangler leaves each text module beside worker.js, and workerd loads only JavaScript beside an
// unbundled Worker, so inline them. Everything else in the bundle stays as Wrangler built it.
const modules = readdirSync(talkto).filter((name) => name !== "worker.js");
const esbuild = createRequire(createRequire(import.meta.url).resolve("wrangler"))("esbuild");
await esbuild.build({
  entryPoints: [join(talkto, "worker.js")],
  outfile: join(talkto, "worker.js"),
  allowOverwrite: true,
  bundle: true,
  format: "esm",
  platform: "neutral",
  loader: { ".md": "text", ".sql": "text" },
  external: ["cloudflare:*", "node:*"],
  logLevel: "warning",
});
for (const name of modules) rmSync(join(talkto, name));

// Keys workerd rejects. Each is optional to TalkTo: no version metadata, and the address comes
// from the proxy in front of workerd instead of a Cloudflare route. Wrangler applied the rules.
for (const key of [
  "account_id",
  "version_metadata",
  "workers_dev",
  "preview_urls",
  "observability",
  "routes",
  "rules",
])
  delete config[key];
// Without IDs workerd names each database by its binding, which stays stable.
const migrationsDirs = new Map();
for (const database of config.d1_databases ?? []) {
  delete database.database_id;
  if (database.migrations_dir) migrationsDirs.set(database.binding, database.migrations_dir);
  delete database.migrations_dir;
}
config.main = "worker.js";
config.no_bundle = true;

cpSync(built, join(talkto, "assets"), {
  recursive: true,
  filter: (path) => !path.endsWith(".map"),
});
config.assets.directory = "assets";

// Signed transfer links reach the binding's objects in the cluster's bucket, where workerd keeps
// them under v1/services/r2/<bucket_name>/. Transfers stay off until the store's address and keys
// are all set. Wakes (Auto-start) stay off until TALKTO_WAKE_KEY is set; pasted routine tokens
// also need TALKTO_WAKE_TOKENS=on.
delete config.vars.TALKTO_R2_ACCOUNT_ID;
for (const name of [
  "BETTER_AUTH_SECRET",
  "TALKTO_SIGNAL_KEY",
  "TALKTO_R2_OBJECT_BASE",
  "TALKTO_R2_ACCESS_KEY_ID",
  "TALKTO_R2_SECRET_ACCESS_KEY",
  "TALKTO_WAKE_KEY",
  "TALKTO_WAKE_TOKENS",
]) {
  const value = process.env[name]?.trim();
  if (value) config.vars[name] = value;
}
writeFileSync(join(talkto, "wrangler.json"), `${JSON.stringify(config, null, 2)}\n`, {
  mode: 0o600,
});

// The migration Worker shares the name and the database binding, by which workerd names a
// database, so it opens TalkTo's D1 data.
const [database] = config.d1_databases;
const directory = join(server, migrationsDirs.get(database.binding));
const migrations = readdirSync(directory)
  .filter((name) => /^\d+.*\.sql$/i.test(name))
  .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
  .map((name) => [name, readFileSync(join(directory, name), "utf8")]);
const migrateProject = {
  name: config.name,
  main: "index.js",
  no_bundle: true,
  compatibility_date: config.compatibility_date,
  d1_databases: [{ binding: database.binding, database_name: database.database_name }],
};
writeFileSync(join(migrate, "wrangler.json"), `${JSON.stringify(migrateProject, null, 2)}\n`);
cpSync(here("workerd-migrate.js"), join(migrate, "index.js"));
writeFileSync(
  join(migrate, "migrations.js"),
  `export const binding = ${JSON.stringify(database.binding)};
export const migrations = ${JSON.stringify(migrations)};
`,
);
console.log(`Built ${talkto} and ${migrate}`);
