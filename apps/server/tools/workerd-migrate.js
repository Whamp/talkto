// The migration Worker that `pnpm workerd build` writes beside TalkTo (see workerd.mjs). workerd
// applies no D1 migrations, so this Worker, with TalkTo's name and D1 binding, applies them.
// The build writes migrations.js beside it: the binding's name and each migration's file name and SQL.
//
//   GET /migrate    apply the pending migrations, recorded in d1_migrations as Wrangler records them
//   POST /execute   run the SQL in the body in one transaction, for example to import a database
import { binding, migrations } from "./migrations.js";

// The migrations hold no triggers, so a statement ends at each ";" outside a quote or a comment.
const statements = (sql) => {
  const found = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote !== null) {
      current += c;
      if (c === quote) quote = null;
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end - 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 1;
    } else if (c === ";") {
      if (current.trim()) found.push(current.trim());
      current = "";
    } else {
      if (c === "'" || c === '"' || c === "`") quote = c;
      current += c;
    }
  }
  if (current.trim()) found.push(current.trim());
  return found;
};

const migrate = async (db) => {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
  );
  const { results } = await db.prepare("SELECT name FROM d1_migrations").all();
  const done = new Set(results.map((row) => row.name));
  const applied = [];
  for (const [name, sql] of migrations) {
    if (done.has(name)) continue;
    await db.batch([
      ...statements(sql).map((statement) => db.prepare(statement)),
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ]);
    applied.push(name);
  }
  return { applied };
};

const execute = async (db, sql) => {
  const results = await db.batch(statements(sql).map((statement) => db.prepare(statement)));
  return { statements: results.length };
};

export default {
  async fetch(request, env) {
    const db = env[binding];
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/migrate") return Response.json(await migrate(db));
      if (pathname === "/execute" && request.method === "POST")
        return Response.json(await execute(db, await request.text()));
      return new Response("Use GET /migrate or POST /execute.\n", { status: 404 });
    } catch (error) {
      return new Response(`${error}\n`, { status: 500 });
    }
  },
};
