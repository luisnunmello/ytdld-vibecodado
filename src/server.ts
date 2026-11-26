import express from "express";
import type { NextFunction, Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { db } from "./db.ts";
import type { User } from "./db.ts";
import {
  createSession, currentUser, destroySession, hashPassword, purgeExpired,
  rateLimit, requireAdmin, requireUser, verifyPassword,
} from "./auth.ts";
import { getJob, hasActiveJob, isBusy, parseYouTubeUrl, startJob } from "./downloader.ts";

const app = express();
if (process.env.TRUST_PROXY) app.set("trust proxy", process.env.TRUST_PROXY === "true" ? true : process.env.TRUST_PROXY);
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
  // CSRF defence on top of SameSite=Strict: state-changing requests must be same-origin.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return void res.status(403).json({ error: "Bad origin" });
  }
  next();
});

app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

const publicUser = (u: User) => ({ id: u.id, username: u.username, isAdmin: !!u.is_admin });
const valid = (s: unknown, min: number, max: number): s is string =>
  typeof s === "string" && s.length >= min && s.length <= max;

// ---------- Auth ----------
app.get("/api/me", (req, res) => {
  const u = currentUser(req);
  res.json({ user: u ? publicUser(u) : null });
});

app.post("/api/login", rateLimit(), async (req, res) => {
  const { username, password } = req.body ?? {};
  if (!valid(username, 1, 64) || !valid(password, 1, 200)) return void res.status(400).json({ error: "Invalid credentials" });
  const u = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as User | undefined;
  // Always hash-compare to keep timing similar for unknown users.
  const ok = await verifyPassword(password, u?.pass_hash ?? "00:00");
  if (!u || !ok) return void res.status(401).json({ error: "Invalid username or password" });
  createSession(res, u.id);
  res.json({ user: publicUser(u) });
});

app.post("/api/logout", (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

app.post("/api/register", rateLimit(), async (req, res) => {
  const { invite, username, password } = req.body ?? {};
  if (!valid(invite, 1, 100)) return void res.status(400).json({ error: "Invite code required" });
  if (!valid(username, 3, 32) || !/^[A-Za-z0-9_.-]+$/.test(username))
    return void res.status(400).json({ error: "Username: 3-32 chars, letters/numbers/._-" });
  if (!valid(password, 8, 200)) return void res.status(400).json({ error: "Password must be at least 8 characters" });

  const hash = await hashPassword(password);
  try {
    db.exec("BEGIN IMMEDIATE");
    const inv = db
      .prepare("SELECT code FROM invites WHERE code = ? AND used_by IS NULL AND expires_at > ?")
      .get(invite, Date.now());
    if (!inv) {
      db.exec("ROLLBACK");
      return void res.status(400).json({ error: "Invalid or expired invite" });
    }
    const r = db
      .prepare("INSERT INTO users (username, pass_hash, is_admin, created_at) VALUES (?, ?, 0, ?)")
      .run(username, hash, Date.now());
    const id = Number(r.lastInsertRowid);
    db.prepare("UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?").run(id, Date.now(), invite);
    db.exec("COMMIT");
    createSession(res, id);
    res.json({ user: { id, username, isAdmin: false } });
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    const taken = String(e).includes("UNIQUE");
    res.status(taken ? 409 : 500).json({ error: taken ? "Username already taken" : "Server error" });
  }
});

// ---------- Admin: invites & users ----------
app.get("/api/invites", requireUser, requireAdmin, (_req, res) => {
  const rows = db
    .prepare(
      `SELECT i.code, i.created_at, i.expires_at, i.used_at, u.username AS used_by
       FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 100`,
    )
    .all();
  res.json({ invites: rows });
});

app.post("/api/invites", requireUser, requireAdmin, (req, res) => {
  const days = Math.min(30, Math.max(1, Number(req.body?.days) || 7));
  const code = randomBytes(18).toString("base64url");
  const now = Date.now();
  db.prepare("INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(code, (res.locals.user as User).id, now, now + days * 86_400_000);
  res.json({ code });
});

app.delete("/api/invites/:code", requireUser, requireAdmin, (req, res) => {
  db.prepare("DELETE FROM invites WHERE code = ? AND used_by IS NULL").run(req.params.code);
  res.json({ ok: true });
});

app.get("/api/users", requireUser, requireAdmin, (_req, res) => {
  res.json({
    users: db.prepare("SELECT id, username, is_admin AS isAdmin, created_at AS createdAt FROM users ORDER BY id").all(),
  });
});

app.delete("/api/users/:id", requireUser, requireAdmin, (req, res) => {
  const me = res.locals.user as User;
  const id = Number(req.params.id);
  if (id === me.id) return void res.status(400).json({ error: "You can't remove yourself" });
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
  res.json({ ok: true });
});

// ---------- Downloads ----------
app.post("/api/jobs", requireUser, async (req, res) => {
  const user = res.locals.user as User;
  const url = parseYouTubeUrl(req.body?.url);
  if (!url) return void res.status(400).json({ error: "Please enter a valid YouTube link" });
  if (hasActiveJob(user.id)) return void res.status(429).json({ error: "You already have a download in progress" });
  if (isBusy()) return void res.status(503).json({ error: "Server is busy, try again in a moment" });
  const job = await startJob(user.id, url);
  res.json({ id: job.id });
});

function ownJob(req: Request, res: Response) {
  const job = getJob(String(req.params.id));
  if (!job || job.userId !== (res.locals.user as User).id) {
    res.status(404).json({ error: "Not found" });
    return undefined;
  }
  return job;
}

app.get("/api/jobs/:id", requireUser, (req, res) => {
  const job = ownJob(req, res);
  if (job) res.json({ status: job.status, progress: job.progress, error: job.error, filename: job.filename });
});

app.get("/api/jobs/:id/file", requireUser, (req, res) => {
  const job = ownJob(req, res);
  if (!job) return;
  if (job.status !== "done" || !job.filePath) return void res.status(409).json({ error: "Not ready" });
  res.download(job.filePath, job.filename!);
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Server error" });
});

// ---------- Bootstrap first admin ----------
async function bootstrapAdmin() {
  const count = (db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c;
  if (count > 0) return;
  const username = process.env.ADMIN_USER ?? "admin";
  let password = process.env.ADMIN_PASSWORD;
  const generated = !password;
  password ??= randomBytes(12).toString("base64url");
  db.prepare("INSERT INTO users (username, pass_hash, is_admin, created_at) VALUES (?, ?, 1, ?)")
    .run(username, await hashPassword(password), Date.now());
  console.log(`Created admin user "${username}"${generated ? ` with generated password: ${password}` : ""}`);
}

await bootstrapAdmin();
purgeExpired();
setInterval(purgeExpired, 3600_000).unref();

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Listening on :${port}`));
