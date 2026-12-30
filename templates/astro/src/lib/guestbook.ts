// The guestbook's data. Call these from pages and API routes (server code), never from a client <script>.
import { db } from "cresslet";

export interface Entry {
  id: number;
  name: string;
  message: string;
  created_at: number;
}

let ready: Promise<void> | undefined;
const init = () => (ready ??= db.exec(`
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`));

export async function listEntries(): Promise<Entry[]> {
  await init();
  return db.query<Entry>(db.sql`SELECT * FROM entries ORDER BY id DESC LIMIT 50`);
}

/** Adds an entry; an error message if it isn't valid. */
export async function addEntry(name: string, message: string): Promise<string | null> {
  name = name.trim().slice(0, 80);
  message = message.trim().slice(0, 500);
  if (!name || !message) return "Write your name and a message.";
  await init();
  await db.run(db.sql`INSERT INTO entries (name, message, created_at) VALUES (${name}, ${message}, ${Date.now()})`);
  return null;
}
