import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { db } from "./db.ts";
import type { User } from "./db.ts";

const SESSION_MS = 365 * 24 * 3600 * 1000;
const COOKIE = "sid";
const secure = process.env.COOKIE_SECURE === "true";

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(pw, salt);
  return `${salt.toString("hex")}:${key.toString("hex")}`;
}

export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  const [salt, key] = (stored ?? "00:00").split(":");
  if (!salt || !key || !stored) { await derive(pw, Buffer.alloc(16)); return false; }
  const expected = Buffer.from(key, "hex");
  const actual = await derive(pw, Buffer.from(salt, "hex"));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const derive = (pw: string, salt: Buffer) =>
  new Promise<Buffer>((res, rej) =>
    scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k))),
  );

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function createSession(res: Response, userId: number) {
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(sha(token), userId, Date.now() + SESSION_MS);
  setCookie(res, token);
}

/** Sliding expiry: every visit pushes the session (and cookie) a year out. */
export function touchSession(req: Request, res: Response) {
  const t = tokenOf(req);
  if (!t) return;
  db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").run(Date.now() + SESSION_MS, sha(t));
  setCookie(res, t);
}

function setCookie(res: Response, token: string) {
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure,
    maxAge: SESSION_MS,
    path: "/",
  });
}

function tokenOf(req: Request): string | undefined {
  const m = req.headers.cookie?.match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`));
  return m?.[1];
}

export function destroySession(req: Request, res: Response) {
  const t = tokenOf(req);
  if (t) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha(t));
  res.clearCookie(COOKIE, { path: "/" });
}

export function currentUser(req: Request): User | undefined {
  const t = tokenOf(req);
  if (!t) return undefined;
  return db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(sha(t), Date.now()) as User | undefined;
}

export function requireUser(req: Request, res: Response, next: NextFunction) {
  const u = currentUser(req);
  if (!u) return void res.status(401).json({ error: "Você não está conectado" });
  res.locals.user = u;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const u = res.locals.user as User;
  if (!u.is_admin) return void res.status(403).json({ error: "Apenas administradores" });
  next();
}

export function purgeExpired() {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
}

/** Simple in-memory limiter for login/register attempts. */
const attempts = new Map<string, { n: number; reset: number }>();
export function rateLimit(max = 10, windowMs = 15 * 60_000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = req.ip ?? "?";
    let a = attempts.get(key);
    if (!a || a.reset < now) attempts.set(key, (a = { n: 0, reset: now + windowMs }));
    if (++a.n > max) return void res.status(429).json({ error: "Muitas tentativas, tente mais tarde" });
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
}, 60_000).unref();
