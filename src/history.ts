import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GatewayError } from "./protocol.ts";
import type { ChatRequest, Message } from "./protocol.ts";

const missing = () => new GatewayError(404, "not_found", "Conversation was not found.");

export class History {
  private db?: DatabaseSync;
  private path: string;

  constructor(path = process.env.CHAT_HISTORY_DB_PATH || join(homedir(), ".direct-llm-gateway", "history.sqlite")) {
    this.path = path;
  }

  close() {
    this.db?.close();
    this.db = undefined;
  }

  private access<T>(operation: (db: DatabaseSync) => T): T {
    try {
      if (!this.db) {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        const db = new DatabaseSync(this.path);
        try {
          db.exec(`
            PRAGMA locking_mode = EXCLUSIVE;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS conversations (
              id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL, activity INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS exchanges (
              seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, conversation TEXT NOT NULL REFERENCES conversations(id),
              model TEXT NOT NULL, user TEXT NOT NULL, assistant TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL DEFAULT 'active'
            );
            CREATE INDEX IF NOT EXISTS transcript ON exchanges(conversation, seq);
            CREATE UNIQUE INDEX IF NOT EXISTS active_exchange ON exchanges(conversation) WHERE status = 'active';
            CREATE TRIGGER IF NOT EXISTS reply_activity AFTER UPDATE OF assistant ON exchanges
            BEGIN
              UPDATE conversations SET activity = (SELECT MAX(activity) + 1 FROM conversations)
              WHERE id = NEW.conversation;
            END;
            UPDATE exchanges SET status = 'interrupted' WHERE status = 'active';
          `);
          this.db = db;
        } catch (error) {
          db.close();
          throw error;
        }
      }
      return operation(this.db);
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError(500, "storage_failure", "Unable to read or save chat history. Check the database path and available disk space.");
    }
  }

  list() {
    return this.access(db => db.prepare("SELECT id, title, model FROM conversations ORDER BY activity DESC").all());
  }

  read(id: string) {
    return this.access(db => {
      const chat = db.prepare("SELECT id, title, model FROM conversations WHERE id = ?").get(id);
      if (!chat) throw missing();
      const exchanges = db.prepare("SELECT id, model, user, assistant, status FROM exchanges WHERE conversation = ? ORDER BY seq").all(id);
      return { ...chat, exchanges };
    });
  }

  configure(id: string, model: string) {
    this.access(db => {
      if (!db.prepare("UPDATE conversations SET model = ? WHERE id = ?").run(model, id).changes) throw missing();
    });
  }

  begin(id: string, exchange: string, chat: ChatRequest) {
    return this.access(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (db.prepare("SELECT 1 FROM exchanges WHERE id = ?").get(exchange)) {
          throw new GatewayError(409, "duplicate_exchange", "This exchange was already submitted. Reopen the chat to see its status.");
        }
        if (db.prepare("SELECT 1 FROM exchanges WHERE conversation = ? AND status = 'active'").get(id)) {
          throw new GatewayError(409, "conversation_busy", "A reply is already in progress in this chat.");
        }
        const user = chat.messages[0];
        const model = chat.provider + "/" + chat.id;
        const title = Array.from(user.content.trim().replace(/\s+/g, " ")).slice(0, 60).join("");
        db.prepare(`INSERT INTO conversations (id, title, model, activity)
          VALUES (?, ?, ?, (SELECT COALESCE(MAX(activity), 0) + 1 FROM conversations))
          ON CONFLICT(id) DO UPDATE SET model = excluded.model, activity = excluded.activity`).run(id, title, model);
        const messages: Message[] = [];
        for (const row of db.prepare("SELECT user, assistant FROM exchanges WHERE conversation = ? AND status = 'completed' ORDER BY seq").iterate(id)) {
          messages.push({ role: "user", content: String(row.user) }, { role: "assistant", content: String(row.assistant) });
        }
        db.prepare("INSERT INTO exchanges (id, conversation, model, user) VALUES (?, ?, ?, ?)").run(exchange, id, model, user.content);
        db.exec("COMMIT");
        return [...messages, user];
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  append(exchange: string, content: string) {
    this.access(db => db.prepare("UPDATE exchanges SET assistant = assistant || ? WHERE id = ?").run(content, exchange));
  }

  finish(exchange: string, status: "completed" | "stopped" | "failed") {
    this.access(db => db.prepare(`UPDATE exchanges SET status =
      CASE WHEN ? = 'failed' AND assistant <> '' THEN 'interrupted' ELSE ? END
      WHERE id = ?`).run(status, status, exchange));
  }
}
