import { DurableObject } from "cloudflare:workers";

export const MAX_ACCOUNTS = 5;
const MAX_EXPLORERS = 20;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ITERATIONS = 100_000;

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function randomToken(bytes = 32) {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(value)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newSalt() {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
}

export async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: base64ToBytes(salt), iterations: ITERATIONS, hash: "SHA-256" },
    key,
    256,
  );
  return bytesToBase64(new Uint8Array(bits));
}

export async function verifyPassword(password, salt, expected) {
  const actual = await hashPassword(password, salt);
  const a = encoder.encode(actual);
  const b = encoder.encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function cleanText(value, limit = 120) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
}

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: Number(row.created_at ?? row.createdAt ?? 0),
  };
}

export class Auth extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, minute INTEGER NOT NULL, count INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS cowork_state (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS explorers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, source_hash TEXT NOT NULL, source_meta_json TEXT NOT NULL, artifact_json TEXT, status TEXT NOT NULL, cursor_json TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, error_code TEXT, language TEXT NOT NULL, requests_json TEXT NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS explorers_owner_hash ON explorers (user_id, source_hash)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS explorer_voice (token_hash TEXT PRIMARY KEY, explorer_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)",
    );
  }

  count() {
    const row = this.sql.exec("SELECT COUNT(*) AS n FROM accounts").toArray()[0];
    return Number(row?.n ?? 0);
  }

  accountsInfo() {
    return { used: this.count(), max: MAX_ACCOUNTS };
  }

  signup({ id, email, name, role, salt, hash, createdAt }) {
    if (this.sql.exec("SELECT id FROM accounts WHERE email = ?", email).toArray()[0]) return { error: "exists" };
    const used = this.count();
    if (used >= MAX_ACCOUNTS) return { error: "full", accounts: { used, max: MAX_ACCOUNTS } };
    this.sql.exec(
      "INSERT INTO accounts (id, email, name, role, salt, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      email,
      name,
      role,
      salt,
      hash,
      createdAt,
    );
    return { ok: true, user: { id, email, name, role, createdAt } };
  }

  createSession(userId, tokenHash, expiresAt) {
    const now = Date.now();
    this.sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);
    this.sql.exec("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", tokenHash, userId, expiresAt);
  }

  session(tokenHash) {
    const row = this.sql
      .exec(
        "SELECT a.id, a.email, a.name, a.role, a.created_at, a.salt, a.hash, s.expires_at FROM sessions s JOIN accounts a ON a.id = s.user_id WHERE s.token_hash = ?",
        tokenHash,
      )
      .toArray()[0];
    if (!row) return null;
    if (Number(row.expires_at) <= Date.now()) {
      this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
      return null;
    }
    return { ...publicUser(row), salt: row.salt, hash: row.hash };
  }

  signout(tokenHash) {
    this.sql.exec("DELETE FROM explorer_voice WHERE user_id IN (SELECT user_id FROM sessions WHERE token_hash = ?)", tokenHash);
    this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
  }

  loginAllowed(email) {
    const minute = Math.floor(Date.now() / 60000);
    const row = this.sql.exec("SELECT minute, count FROM login_attempts WHERE key = ?", email).toArray()[0];
    if (row && Number(row.minute) === minute && Number(row.count) >= 12) return false;
    if (row && Number(row.minute) === minute) {
      this.sql.exec("UPDATE login_attempts SET count = count + 1 WHERE key = ?", email);
    } else {
      this.sql.exec("INSERT INTO login_attempts (key, minute, count) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET minute = excluded.minute, count = 1", email, minute);
    }
    if (Math.random() < 0.02) this.sql.exec("DELETE FROM login_attempts WHERE minute < ?", minute - 5);
    return true;
  }

  loginSucceeded(email) {
    this.sql.exec("DELETE FROM login_attempts WHERE key = ?", email);
  }

  findAccount(rowId) {
    return this.sql.exec("SELECT id, email, name, role, salt, hash, created_at FROM accounts WHERE id = ?", rowId).toArray()[0] ?? null;
  }

  findByEmail(email) {
    return this.sql.exec("SELECT id, email, name, role, salt, hash, created_at FROM accounts WHERE email = ?", email).toArray()[0] ?? null;
  }

  deleteAccount(userId) {
    const uploads = this.sql.exec("SELECT key FROM uploads WHERE user_id = ?", userId).toArray();
    this.sql.exec("DELETE FROM uploads WHERE user_id = ?", userId);
    this.sql.exec("DELETE FROM sessions WHERE user_id = ?", userId);
    this.sql.exec("DELETE FROM cowork_state WHERE user_id = ?", userId);
    this.sql.exec("DELETE FROM explorer_voice WHERE user_id = ?", userId);
    this.sql.exec("DELETE FROM explorers WHERE user_id = ?", userId);
    this.sql.exec("DELETE FROM accounts WHERE id = ?", userId);
    return { uploadKeys: uploads.map((row) => row.key) };
  }

  getCoworkState(userId) {
    const row = this.sql.exec("SELECT data FROM cowork_state WHERE user_id = ?", userId).toArray()[0];
    if (!row) return null;
    try {
      return JSON.parse(row.data);
    } catch {
      return null;
    }
  }

  saveCoworkState(userId, state) {
    const data = JSON.stringify(state ?? {});
    this.sql.exec(
      "INSERT INTO cowork_state (user_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      userId,
      data,
      Date.now(),
    );
  }

  addUpload({ id, userId, key, name, size, type, createdAt }) {
    this.sql.exec(
      "INSERT INTO uploads (id, user_id, key, name, size, type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      userId,
      key,
      name,
      size,
      type,
      createdAt,
    );
  }

  listUploads(userId) {
    return this.sql
      .exec("SELECT id, name, size, type, created_at FROM uploads WHERE user_id = ? ORDER BY created_at DESC", userId)
      .toArray()
      .map((row) => ({ id: row.id, name: row.name, size: Number(row.size), type: row.type, createdAt: Number(row.created_at) }));
  }

  getUpload(userId, id) {
    const row = this.sql.exec("SELECT id, user_id, key, name, size, type, created_at FROM uploads WHERE id = ? AND user_id = ?", id, userId).toArray()[0];
    return row ? { id: row.id, userId: row.user_id, key: row.key, name: row.name, size: Number(row.size), type: row.type, createdAt: Number(row.created_at) } : null;
  }

  deleteUpload(userId, id) {
    const row = this.getUpload(userId, id);
    if (!row) return null;
    this.sql.exec("DELETE FROM uploads WHERE id = ? AND user_id = ?", id, userId);
    return row;
  }

  cleanupExplorers() {
    const now = Date.now();
    this.sql.exec("DELETE FROM explorer_voice WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM explorers WHERE expires_at <= ?", now);
  }

  findExplorerByHash(userId, sourceHash) {
    this.cleanupExplorers();
    return this.sql
      .exec("SELECT * FROM explorers WHERE user_id = ? AND source_hash = ? AND expires_at > ?", userId, sourceHash, Date.now())
      .toArray()[0] ?? null;
  }

  saveExplorer(row) {
    // Keep only the newest explorers of each owner.
    const old = this.sql
      .exec("SELECT id FROM explorers WHERE user_id = ? ORDER BY created_at DESC LIMIT 100 OFFSET ?", row.user_id, MAX_EXPLORERS - 1)
      .toArray();
    for (const { id } of old) {
      this.sql.exec("DELETE FROM explorer_voice WHERE explorer_id = ?", id);
      this.sql.exec("DELETE FROM explorers WHERE id = ?", id);
    }
    this.sql.exec(
      `INSERT INTO explorers (id, user_id, kind, source_hash, source_meta_json, artifact_json, status, cursor_json, revision, created_at, expires_at, error_code, language, requests_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.user_id,
      row.kind,
      row.source_hash,
      row.source_meta_json,
      row.artifact_json,
      row.status,
      row.cursor_json,
      row.revision,
      row.created_at,
      row.expires_at,
      row.error_code,
      row.language,
      row.requests_json,
    );
    return row;
  }

  finishExplorer(id, userId, artifactJson) {
    // Only updates, so that an explorer removed meanwhile, such as with its account, stays removed.
    const done = this.sql.exec(
      "UPDATE explorers SET artifact_json = ?, status = 'ready' WHERE id = ? AND user_id = ? RETURNING id",
      artifactJson,
      id,
      userId,
    );
    return done.toArray().length === 1;
  }

  moveExplorer(id, userId, revision, cursorJson, requestsJson) {
    const moved = this.sql.exec(
      "UPDATE explorers SET cursor_json = ?, requests_json = ?, revision = revision + 1 WHERE id = ? AND user_id = ? AND revision = ? RETURNING id",
      cursorJson,
      requestsJson,
      id,
      userId,
      revision,
    );
    return moved.toArray().length === 1;
  }

  revokeExplorerVoice(id, userId) {
    this.sql.exec("DELETE FROM explorer_voice WHERE explorer_id = ? AND user_id = ?", id, userId);
  }

  getExplorer(id, userId) {
    this.cleanupExplorers();
    return this.sql.exec("SELECT * FROM explorers WHERE id = ? AND user_id = ? AND expires_at > ?", id, userId, Date.now()).toArray()[0] ?? null;
  }

  deleteExplorer(id, userId) {
    const row = this.getExplorer(id, userId);
    if (!row) return false;
    this.sql.exec("DELETE FROM explorer_voice WHERE explorer_id = ?", id);
    this.sql.exec("DELETE FROM explorers WHERE id = ? AND user_id = ?", id, userId);
    return true;
  }

  issueExplorerVoice(tokenHash, explorerId, userId, expiresAt) {
    this.revokeExplorerVoice(explorerId, userId);
    this.sql.exec(
      "INSERT INTO explorer_voice (token_hash, explorer_id, user_id, expires_at) VALUES (?, ?, ?, ?)",
      tokenHash,
      explorerId,
      userId,
      expiresAt,
    );
  }

  explorerVoice(tokenHash) {
    this.cleanupExplorers();
    return this.sql.exec("SELECT * FROM explorer_voice WHERE token_hash = ? AND expires_at > ?", tokenHash, Date.now()).toArray()[0] ?? null;
  }
}
