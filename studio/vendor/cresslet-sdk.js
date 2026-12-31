// The `cresslet` SDK: `import { db, files, email, secrets, app } from "cresslet"` in an app's server code.
// Bundled into the app (platform-neutral, no imports). Each Cresslet runtime (platform sandbox, `cresslet dev`, studio
// preview) publishes the app's env on globalThis[Symbol.for("cresslet.runtime")]:
//   { contract: number, runtime: string, paramStyle: "?" | "$n", env: Env | null }
// `env` is null while the app's module evaluates (bindings exist once a handler runs). `contract` grows by one with
// each addition to the env the SDK relies on; FEATURES says which contract each part of the SDK needs, so a new SDK on
// an older runtime fails with a message saying what to update. Keep in sync with docs/app-format.md (cresslet repo).
//
// One self-contained file with erasable TypeScript only: the cresslet repo vendors it into the studio by stripping its
// types (node:module stripTypeScriptTypes), and its declarations are the package's published types.
// Types: the SDK, the `env` handler argument, and the Workers globals the runtime provides. See
// https://github.com/ODumpling/cresslet/blob/main/docs/app-format.md

/** A value that can be a SQL parameter. */
                                                                    
                                          

                            
                  
                                                                                                              
                          
 
/** One statement's result in db.batch: its rows (if it returns any), and the rows it changed. */
                                                         
            
 
/** A statement for env.db.batch. */
                            
              
                      
                                                                                                    
                
 

/** The database as the `env` argument has it: SQL strings with `?` parameters. */
                              
                                                                   
                                                                        
                                                              
                                   
                                                                                                  
                                                         
                                                                                                                            
                                                                 
 

                        
      
                
                                                                                
                                    
                   
                                             
                                     
                                                                                                          
 

/** An email from the app. Its sender is always `<app name>@<the server's mail domain>`. */
                               
                                                                                
                        
                  
                                                                         
                
                
                                                            
                   
                                                                            
                    
 

                              
                                                                      
                    
                                                                                                               
                     
 

                        
                                                                                                                           
                                                    
 

                          
             
               
              
                   
                                                                                                         
               
 

/** The `env` argument of fetch(req, env, ctx) and scheduled(event, env, ctx). */
                      
                                 
                  
                              
               
                                            
                
                                                                       
                                            
               
 

/** Argument of `scheduled(event, env, ctx)`, run for each `crons` entry in cresslet.json (UTC). */
                                 
                    
                                                 
               
                                          
                        
 

                                   
                                             
 

/**
 * A parameterized statement from db.sql`...`: each `${value}` is a parameter, never SQL text, written as the
 * database's placeholder when it runs. Awaiting it runs it (the rows, like db.query).
 */
                                                          
                                      
                                       
                                                                                                    
                                                         
 

// `Query<any>` (public API, as published before): a query of any row type is accepted where its rows aren't used.
                           
     
                                                                                                                     
                                                                                                        
     
                                                                                              
                                                
                                                                   
                                                     
                                                                        
                                             
                                                              
     
                                                                                                                  
                                                                             
     
                                               
                                                                
                                                               
                                   
     
                                                                                                                     
                                                                                                                                             
                                                                                                                        
     
                                                                                 
 

                          
                                                                       
                            
                                                          
                                             
 

                                       
              
           
                                                       
                           
 
/** Key → JSON value store with optional TTLs, kept in the app's own database (table `_cresslet_kv`). */
                     
                                                                                
                                                   
                                         
                                                                              
                                     
                                                                                                                              
                                                                              
                                                                                     
                                                                                          
 

                
                  
                                    
   
                                                                                                    
                       
                 
                                      
   
                       
                   
   
                          
                                                                                      
                          
   
 

/** What a runtime publishes on globalThis[KEY] (checked at each use: it may be missing, older, or not set up yet). */
                   
                   
                   
                      
                  
 
/** A runtime whose bindings are there (a handler is running). */
                                            

/** This SDK's version. */
const VERSION         = "0.7.0";
const KEY = Symbol.for("cresslet.runtime");
/**
 * Runtime contract each SDK feature needs. 1: env published for the SDK, db.batch, paramStyle. 2: env.db.raw and
 * `raw` batch statements (rows as arrays). 3: env.email.
 */
const FEATURES                         = { db: 1, "db.batch": 1, "db.raw": 2, kv: 1, files: 1, email: 3, secrets: 1, app: 1 };
/** The runtime contract this SDK needs for all of its features. */
const CONTRACT         = Math.max(...Object.values(FEATURES));

/** Thrown for SDK misuse: no runtime, used at module top level, a runtime too old for a feature, a missing secret. */
class CressletError extends Error {
           name = "CressletError";
}

function runtime(feature        )                {
  const rt = (globalThis                                      )[KEY];
  const need = FEATURES[feature] ?? FEATURES[feature.split(".")[0]] ?? CONTRACT;
  if (!rt || typeof rt !== "object") {
    throw new CressletError(
      `cresslet: \`${feature}\` from "cresslet" needs a Cresslet runtime that supports the SDK (runtime contract ${need}, ` +
        `cresslet SDK ${VERSION}), and none was found. The platform, \`cresslet dev\` or the studio preview running this app ` +
        `is older than the SDK (update it: e.g. \`npm i -D cresslet@latest\` for \`cresslet dev\`), or this code isn't ` +
        `running on Cresslet. The \`env\` argument of fetch(req, env) works on every version.`,
    );
  }
  const r = rt                    ;
  if (!((r.contract ?? NaN) >= need)) {
    throw new CressletError(
      `cresslet: \`${feature}\` needs Cresslet runtime contract ${need}, but this runtime (${r.runtime ?? "unknown"}) ` +
        `provides contract ${r.contract}. Update the platform / \`cresslet dev\` / studio, or use an older cresslet SDK.`,
    );
  }
  if (!r.env) {
    throw new CressletError(
      `cresslet: \`${feature}\` was used while the app's module was loading. Bindings (db, files, email, secrets, app) exist ` +
        `only once a handler runs: call them inside fetch() / scheduled() or code they call, not at module top level.`,
    );
  }
  return r                 ; // contract and env checked above
}
const env = (feature        )      => runtime(feature).env;

// ---- db

/** A parameterized statement built by db.sql`...`; placeholders are written for the runtime's provider when it runs. */
// Brand, not instanceof: a query from another copy of the SDK (one a dependency bundled) is still a query.
const QUERY                = Symbol.for("cresslet.query");
const isQuery = (q         )                => !!q && (q                         )[QUERY] === true;

class SqlQuery                              {
                                              
                                               
  get [QUERY]()       {
    return true;
  }
  constructor(strings                   , values                    ) {
    // Nested queries (db.sql fragments) are spliced in, their values kept as parameters.
    const s = [strings[0]];
    const v             = [];
    values.forEach((value, i) => {
      if (isQuery(value)) {
        s[s.length - 1] += value.strings[0];
        for (let j = 0; j < value.values.length; j++) {
          v.push(value.values[j]);
          s.push(value.strings[j + 1]);
        }
        s[s.length - 1] += strings[i + 1];
      } else {
        if (value === undefined) throw new CressletError(`cresslet: db.sql value ${i + 1} is undefined (use null for SQL NULL)`);
        v.push(value            ); // other values are the runtime's to accept or refuse, as with db.query params
        s.push(strings[i + 1]);
      }
    });
    this.strings = Object.freeze(s);
    this.values = Object.freeze(v);
    Object.freeze(this);
  }
  /** SQL text with placeholders in `style` ("?" or "$n"), and its parameters. */
  compile(style = "?")                                      {
    if (style !== "?" && style !== "$n") throw new CressletError(`cresslet: unknown placeholder style ${style}`);
    const sql = this.strings.reduce((acc, part, i) => acc + (style === "?" ? "?" : `$${i}`) + part);
    return { sql, params: [...this.values] };
  }
  /** `await db.sql\`...\`` runs it like db.query: the rows. */
  then                      (
    resolve                                               ,
    reject                                                     ,
  )                   {
    return db.query(this).then(resolve, reject);
  }
  catch           (reject                                                   )                   {
    return db.query(this).catch(reject);
  }
  finally(f                      )               {
    return db.query(this).finally(f);
  }
}

/** (sql, params) for a call: a db.sql query (no extra params), or a SQL string and its params. */
function statement(feature        , q         , params            )                                                       {
  const rt = runtime(feature);
  if (isQuery(q)) {
    if (params.length) throw new CressletError(`cresslet: ${feature}(db.sql\`...\`) takes no extra parameters; interpolate them`);
    return [rt, q.compile(rt.paramStyle ?? "?")];
  }
  if (typeof q !== "string") throw new CressletError(`cresslet: ${feature} takes a SQL string or a db.sql\`...\` query`);
  return [rt, { sql: q, params }];
}

function sql         (strings                      , ...values           )           {
  if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
    throw new CressletError("cresslet: db.sql is a tagged template: db.sql`SELECT * FROM t WHERE id = ${id}`");
  }
  // (an invalid escape sequence's cooked string is undefined)
  if ((strings                                   ).includes(undefined)) {
    throw new CressletError("cresslet: db.sql has an invalid escape sequence in its SQL text");
  }
  return new SqlQuery   (strings, values);
}

/** The app's database. SQL is the provider's own dialect (SQLite). */
export const db           = Object.freeze({
  sql,
  async query   (q                   , ...params            )               {
    const [rt, s] = statement("db.query", q, params);
    return rt.env.db.query   (s.sql, ...s.params);
  },
  async first   (q                   , ...params            )                    {
    const [rt, s] = statement("db.first", q, params);
    return rt.env.db.first   (s.sql, ...s.params);
  },
  async run(q                         , ...params            )                     {
    const [rt, s] = statement("db.run", q, params);
    return rt.env.db.run(s.sql, ...s.params);
  },
  async raw(q                         , ...params            )                       {
    const [rt, s] = statement("db.raw", q, params);
    if (typeof rt.env.db.raw !== "function") {
      throw new CressletError(`cresslet: db.raw isn't supported by this runtime (${rt.runtime ?? "unknown"}); update it`);
    }
    return rt.env.db.raw(s.sql, ...s.params);
  },
  async exec(q        )                {
    if (typeof q !== "string") throw new CressletError("cresslet: db.exec takes a SQL string (no parameters)");
    return env("db.exec").db.exec(q);
  },
  /** Runs the statements in one transaction (all or none), with no other statement in between. */
  async batch(statements                                         )                         {
    if (!Array.isArray(statements)) throw new CressletError("cresslet: db.batch takes an array of statements");
    const raw = statements.some((q) => !!q && typeof q === "object" && !isQuery(q) && (q             ).raw === true);
    const rt = runtime(raw ? "db.raw" : "db.batch");
    const list = statements.map((q         , i)            => {
      if (isQuery(q)) return q.compile(rt.paramStyle ?? "?");
      if (typeof q === "string") return { sql: q, params: [] };
      const st = q                             ;
      if (st && typeof st.sql === "string") {
        if (st.params !== undefined && !Array.isArray(st.params)) {
          throw new CressletError(`cresslet: db.batch statement ${i + 1}: params must be an array`);
        }
        return st.raw === true ? { sql: st.sql, params: [...(st.params ?? [])], raw: true } : { sql: st.sql, params: [...(st.params ?? [])] };
      }
      throw new CressletError(`cresslet: db.batch statement ${i + 1} is not a db.sql query, SQL string or { sql, params }`);
    });
    if (typeof rt.env.db.batch !== "function") {
      throw new CressletError(`cresslet: db.batch isn't supported by this runtime (${rt.runtime ?? "unknown"}); update it`);
    }
    return rt.env.db.batch(list);
  },
});

// ---- kv: keys → JSON values with an optional TTL, kept in the app's own database (table _cresslet_kv), so it needs
// nothing from the runtime beyond db (contract 1) and lives, is backed up and is rolled back with the app's data.

const KV_TABLE = "_cresslet_kv";
const kvSchema = new WeakMap                            (); // env.db → Promise (once per runtime env)
const kvKey = (key         )         => {
  if (typeof key !== "string" || key === "" || key.length > 512) {
    throw new CressletError("cresslet: kv keys are non-empty strings of up to 512 characters");
  }
  return key;
};
const kvTtl = (opts                               )                => {
  const ttl = opts?.ttl;
  if (ttl === undefined || ttl === null) return null;
  if (typeof ttl !== "number" || !(ttl > 0) || !Number.isFinite(ttl)) throw new CressletError("cresslet: kv ttl is a number of seconds > 0");
  return Date.now() + Math.round(ttl * 1000);
};
async function kvDb(feature        )                    {
  const e = env(feature);
  let ready = kvSchema.get(e.db);
  if (!ready) {
    ready = e.db.exec(
      `CREATE TABLE IF NOT EXISTS ${KV_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER);
       CREATE INDEX IF NOT EXISTS ${KV_TABLE}_expires ON ${KV_TABLE} (expires_at)`,
    );
    kvSchema.set(e.db, ready);
    ready.catch(() => kvSchema.delete(e.db));
  }
  await ready;
  return db;
}
/** A _cresslet_kv row as SQLite returns it. */
                 
              
                
                            
 
const live = (now        ) => sql`(expires_at IS NULL OR expires_at > ${now})`;
// Each write also drops a few expired entries, so they don't pile up.
const sweep = (now        ) =>
  sql`DELETE FROM _cresslet_kv WHERE key IN (SELECT key FROM _cresslet_kv WHERE expires_at <= ${now} LIMIT 20)`;

export const kv     = Object.freeze({
  /** The value stored under `key` (as set: JSON round-tripped), or null when missing or expired. */
  async get   (key        )                    {
    const d = await kvDb("kv.get");
    const row = await d.first(sql                      `SELECT value FROM _cresslet_kv WHERE key = ${kvKey(key)} AND ${live(Date.now())}`);
    return row ? (JSON.parse(row.value)     ) : null;
  },
  /** Stores a JSON-serializable value; `{ ttl }` (seconds) makes it expire. */
  async set(key        , value         , opts                   )                {
    const k = kvKey(key);
    const text                     = JSON.stringify(value);
    if (text === undefined) throw new CressletError("cresslet: kv.set value must be JSON-serializable (not undefined)");
    const expires = kvTtl(opts);
    const d = await kvDb("kv.set");
    await d.batch([
      sql`INSERT INTO _cresslet_kv (key, value, expires_at) VALUES (${k}, ${text}, ${expires})
          ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      sweep(Date.now()),
    ]);
  },
  /** Removes `key` (no error when it isn't there). */
  async delete(key        )                {
    const d = await kvDb("kv.delete");
    await d.run(sql`DELETE FROM _cresslet_kv WHERE key = ${kvKey(key)}`);
  },
  /**
   * Adds `by` (default 1) to the number under `key` atomically and returns the result; a missing, expired or
   * non-number value counts as 0. `{ ttl }` applies when the counter starts (a fixed window: rate limits).
   */
  async incr(key        , by         = 1, opts                   )                  {
    if (typeof by !== "number" || !Number.isFinite(by)) throw new CressletError("cresslet: kv.incr amount must be a finite number");
    const k = kvKey(key);
    const now = Date.now();
    const expires = kvTtl(opts);
    // the platform binds JS numbers as REAL: keep whole-number counters INTEGER
    const step = Number.isInteger(by) ? sql`CAST(${by} AS INTEGER)` : sql`${by}`;
    const d = await kvDb("kv.incr");
    const [res] = await d.batch([
      sql`INSERT INTO _cresslet_kv (key, value, expires_at) VALUES (${k}, ${JSON.stringify(by)}, ${expires})
          ON CONFLICT (key) DO UPDATE SET
            value = CASE WHEN expires_at <= ${now} OR json_valid(value) = 0 OR json_type(value) NOT IN ('integer', 'real')
                         THEN excluded.value ELSE CAST(value AS NUMERIC) + ${step} END,
            expires_at = CASE WHEN expires_at <= ${now} THEN excluded.expires_at ELSE expires_at END
          RETURNING value`,
      sweep(now),
    ]);
    return Number(res.rows[0].value);
  },
  /** Live entries whose key starts with `prefix`, in key order: `{ key, value, expiresAt }[]` (at most `limit`, 1000). */
  async list   (prefix         = "", { limit = 1000 }                     = {})                        {
    if (typeof prefix !== "string") throw new CressletError("cresslet: kv.list prefix must be a string");
    const n = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 1000)));
    const d = await kvDb("kv.list");
    const like = prefix.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    const rows = await d.query(
      sql       `SELECT key, value, expires_at FROM _cresslet_kv WHERE key LIKE ${like} ESCAPE '\\' AND ${live(Date.now())}
          ORDER BY key LIMIT ${n}`,
    );
    return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value)     , expiresAt: r.expires_at ?? null }));
  },
});

// ---- files

/** The app's file storage. */
export const files        = Object.freeze       ({
  put: (key, body, opts) => env("files").files.put(key, body, opts),
  get: (key) => env("files").files.get(key),
  delete: (key) => env("files").files.delete(key),
  list: (prefix) => env("files").files.list(prefix),
});

// ---- email

const isAddress = (v         )              => typeof v === "string" && v.length <= 254 && /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/.test(v);

/**
 * Email from the app: `await email.send({ to, subject, text })`. No keys and no setup: the server sends it as
 * `<app name>@<its mail domain>`. Only production delivers; elsewhere the message is logged.
 */
export const email        = Object.freeze       ({
  async send(message) {
    const { email } = env("email");
    if (!email) throw new CressletError(`cresslet: email isn't supported by this runtime (${runtime("email").runtime ?? "unknown"})`);
    // The platform checks all of this again, and more (server/app-mail.ts in the cresslet repo): here so that
    // `cresslet dev` and the studio preview, which only log the message, refuse it too.
    const m = message                                            ;
    const to = [m?.to].flat();
    if (!to.length || !to.every(isAddress)) throw new CressletError("cresslet: email.send: `to` must be an email address, or a list of them");
    if (to.length > 10) throw new CressletError("cresslet: email.send: at most 10 recipients per email");
    if (typeof m?.subject !== "string" || !m.subject.trim() || m.subject.length > 255 || /[\r\n]/.test(m.subject)) {
      throw new CressletError("cresslet: email.send: `subject` must be one line of 1-255 characters");
    }
    if ((m.text && typeof m.text !== "string") || (m.html && typeof m.html !== "string")) throw new CressletError("cresslet: email.send: `text` and `html` must be strings");
    if (!m.text && !m.html) throw new CressletError("cresslet: email.send: `text` or `html` is required");
    if (m.replyTo !== undefined && !isAddress(m.replyTo)) throw new CressletError("cresslet: email.send: `replyTo` must be an email address");
    if (m.fromName !== undefined && (!m.fromName.trim() || m.fromName.length > 64 || /[<>"\\@\r\n]|cresslet/i.test(m.fromName))) {
      throw new CressletError('cresslet: email.send: `fromName` must be 1-64 characters, without < > " \\ @ or the word "cresslet"');
    }
    return email.send(message);
  },
});

// ---- secrets: secrets.get(name) (required), secrets.optional(name), and plain record access (secrets.NAME)

const own = (o        , k             )              => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
const methods          = {
  get(name) {
    const all = env("secrets").secrets;
    if (!own(all, name)) {
      throw new CressletError(
        `cresslet: secret ${JSON.stringify(name)} is not set. Set it with \`cresslet secrets set ${name}=…\` ` +
          `(claimed apps), or in .env.cresslet for \`cresslet dev\` and the studio preview.`,
      );
    }
    return all[name];
  },
  optional(name) {
    const all = env("secrets").secrets;
    return own(all, name) ? all[name] : undefined;
  },
};
// The target stays empty and extensible: every trap answers from the live env.secrets.
/**
 * The app's secrets: `secrets.get("NAME")` (throws if unset), `secrets.optional("NAME")`, or record access
 * (`secrets.NAME`, `Object.keys(secrets)`). A secret named `get` or `optional` is read with secrets.get(name).
 */
export const secrets = new Proxy        (Object.create(null)          , {
  get(_t, k) {
    if (k === "get" || k === "optional") return methods[k];
    if (typeof k !== "string") return undefined;
    const all = env("secrets").secrets;
    return own(all, k) ? all[k] : undefined;
  },
  has: (_t, k) => own(env("secrets").secrets, k),
  ownKeys: () => Object.keys(env("secrets").secrets),
  getOwnPropertyDescriptor(_t, k) {
    const all = env("secrets").secrets;
    return own(all, k) ? { value: all[k], enumerable: true, configurable: true, writable: false } : undefined;
  },
  set: () => false,
  defineProperty: () => false,
  deleteProperty: () => false,
  preventExtensions: () => false, // Object.freeze(secrets) throws instead of breaking the proxy's other traps
})                                              ; // the traps above provide both

// ---- app

/** The app's id, name, public URL and current deploy id. */
export const app                                            = Object.freeze({
  get id() {
    return env("app").app.id;
  },
  get name() {
    return env("app").app.name;
  },
  get url() {
    return env("app").app.url;
  },
  get deployId() {
    return env("app").app.deployId;
  },
  /** "production", or the environment (`staging`); older servers and `cresslet dev`: "production". */
  get env() {
    return env("app").app.env ?? "production";
  },
  toJSON()          {
    return { ...env("app").app };
  },
});

export { CressletError, VERSION, CONTRACT };
