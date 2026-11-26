import express from "express";
import type { NextFunction, Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { db } from "./db.ts";
import type { User } from "./db.ts";
import {
  createSession, currentUser, destroySession, hashPassword, purgeExpired,
  rateLimit, requireAdmin, requireUser, touchSession, verifyPassword,
} from "./auth.ts";
import { HEAVY_SECONDS, getJob, jobsOf, parseYouTubeUrl, queueFull, removeJob, startJob, view } from "./downloader.ts";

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
    if (origin && new URL(origin).host !== req.headers.host) return void res.status(403).json({ error: "Origem inválida" });
  }
  next();
});

app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

const publicUser = (u: User) => ({ id: u.id, username: u.username, isAdmin: !!u.is_admin, hasPassword: !!u.pass_hash });
const valid = (s: unknown, min: number, max: number): s is string =>
  typeof s === "string" && s.length >= min && s.length <= max;

// ---------- Auth ----------
app.get("/api/me", (req, res) => {
  const u = currentUser(req);
  if (u) touchSession(req, res);
  res.json({ user: u ? publicUser(u) : null });
});

app.post("/api/login", rateLimit(), async (req, res) => {
  const { username, password } = req.body ?? {};
  if (!valid(username, 1, 64) || !valid(password, 1, 200)) return void res.status(400).json({ error: "Credenciais inválidas" });
  const u = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as User | undefined;
  const ok = await verifyPassword(password, u?.pass_hash ?? null);
  if (!u || !ok) return void res.status(401).json({ error: "Usuário ou senha inválidos" });
  createSession(res, u.id);
  res.json({ user: publicUser(u) });
});

// Passwordless sign-in through a personal access link.
app.post("/api/redeem", rateLimit(), (req, res) => {
  const { key } = req.body ?? {};
  if (!valid(key, 10, 100)) return void res.status(400).json({ error: "Link inválido" });
  const u = db.prepare("SELECT * FROM users WHERE link_token = ?").get(key) as User | undefined;
  if (!u) return void res.status(401).json({ error: "Este link não é mais válido" });
  createSession(res, u.id);
  res.json({ user: publicUser(u) });
});

app.post("/api/logout", (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

// Set or change your own password (guests can add one as a fallback).
app.post("/api/password", requireUser, rateLimit(), async (req, res) => {
  const u = res.locals.user as User;
  const { current, next } = req.body ?? {};
  if (!valid(next, 8, 200)) return void res.status(400).json({ error: "A senha deve ter pelo menos 8 caracteres" });
  if (u.pass_hash && !(valid(current, 1, 200) && (await verifyPassword(current, u.pass_hash))))
    return void res.status(403).json({ error: "A senha atual está incorreta" });
  db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(await hashPassword(next), u.id);
  res.json({ ok: true });
});

// ---------- Admin: guests ----------
const newToken = () => randomBytes(24).toString("base64url");

app.get("/api/guests", requireUser, requireAdmin, (_req, res) => {
  res.json({
    guests: db
      .prepare("SELECT id, username, link_token AS linkToken, pass_hash IS NOT NULL AS hasPassword FROM users WHERE is_admin = 0 ORDER BY id")
      .all(),
  });
});

app.post("/api/guests", requireUser, requireAdmin, (req, res) => {
  const { name } = req.body ?? {};
  if (!valid(name, 2, 32) || !/^[A-Za-z0-9_.-]+$/.test(name))
    return void res.status(400).json({ error: "Nome: 2 a 32 caracteres, letras, números e ._-" });
  try {
    db.prepare("INSERT INTO users (username, link_token, is_admin, created_at) VALUES (?, ?, 0, ?)").run(name, newToken(), Date.now());
    res.json({ ok: true });
  } catch {
    res.status(409).json({ error: "Esse nome já está em uso" });
  }
});

// New link: the old one stops working and existing sessions are signed out.
app.post("/api/guests/:id/link", requireUser, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.prepare("UPDATE users SET link_token = ? WHERE id = ? AND is_admin = 0").run(newToken(), id);
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND user_id IN (SELECT id FROM users WHERE is_admin = 0)").run(id);
  res.json({ ok: true });
});

app.delete("/api/guests/:id", requireUser, requireAdmin, (req, res) => {
  db.prepare("DELETE FROM users WHERE id = ? AND is_admin = 0").run(Number(req.params.id));
  res.json({ ok: true });
});

// ---------- Downloads / queue ----------
app.get("/api/jobs", requireUser, (_req, res) => {
  res.json({ jobs: jobsOf((res.locals.user as User).id).map(view), heavyMinutes: Math.round(HEAVY_SECONDS / 60) });
});

app.post("/api/jobs", requireUser, async (req, res) => {
  const user = res.locals.user as User;
  const url = parseYouTubeUrl(req.body?.url);
  if (!url) return void res.status(400).json({ error: "Digite um link válido do YouTube" });
  if (queueFull(user.id)) return void res.status(429).json({ error: "Sua fila está cheia, aguarde ou cancele algum item" });
  const job = await startJob(user.id, url);
  res.json({ id: job.id });
});

function ownJob(req: Request, res: Response) {
  const job = getJob(String(req.params.id));
  if (!job || job.userId !== (res.locals.user as User).id) {
    res.status(404).json({ error: "Não encontrado" });
    return undefined;
  }
  return job;
}

app.get("/api/jobs/:id/file", requireUser, (req, res) => {
  const job = ownJob(req, res);
  if (!job) return;
  if (job.status !== "done" || !job.filePath) return void res.status(409).json({ error: "Ainda não está pronto" });
  res.download(job.filePath, job.filename!);
});

// Cancels the job if it is still running, and removes it and its file from the queue.
app.delete("/api/jobs/:id", requireUser, (req, res) => {
  const job = ownJob(req, res);
  if (!job) return;
  removeJob(job);
  res.json({ ok: true });
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Erro no servidor" });
});

// ---------- Bootstrap first admin ----------
async function bootstrapAdmin() {
  const count = (db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c;
  if (count > 0) return;
  const username = process.env.ADMIN_USER ?? "admin";
  let password = process.env.ADMIN_PASSWORD || undefined; // compose passes "" when unset
  const generated = !password;
  password ??= randomBytes(12).toString("base64url");
  db.prepare("INSERT INTO users (username, pass_hash, is_admin, created_at) VALUES (?, ?, 1, ?)")
    .run(username, await hashPassword(password), Date.now());
  console.log(`Created admin user "${username}"${generated ? ` with generated password: ${password}` : ""}`);
}

await bootstrapAdmin();
purgeExpired();
setInterval(purgeExpired, 3600_000).unref();

const port = Number(process.env.PORT ?? 3039);
app.listen(port, () => console.log(`Listening on :${port}`));
