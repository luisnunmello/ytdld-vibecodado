import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { mkdir, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type JobStatus = "checking" | "queued" | "downloading" | "converting" | "done" | "error";

export interface Job {
  id: string;
  userId: number;
  url: string;
  status: JobStatus;
  progress: number;
  title?: string;
  /** Long videos run alone: nothing else downloads while one is running. */
  heavy: boolean;
  error?: string;
  filename?: string;
  filePath?: string;
  dir: string;
  createdAt: number;
  proc?: Proc;
  cancelled?: boolean;
}

type Proc = ChildProcessByStdio<null, Readable, Readable>;

const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT ?? 2);
const MAX_DURATION = Number(process.env.MAX_DURATION_SECONDS ?? 3600);
export const HEAVY_SECONDS = Number(process.env.HEAVY_SECONDS ?? 1200);
const MAX_QUEUE_PER_USER = Number(process.env.MAX_QUEUE_PER_USER ?? 5);
const FINISHED_TTL_MS = 30 * 60_000;
const ROOT = join(tmpdir(), "ytmp3");
const CACHE_DIR = join(tmpdir(), "yt-dlp-cache"); // home is read-only in the container

const jobs = new Map<string, Job>();
const isRunning = (j: Job) => j.status === "downloading" || j.status === "converting";
const isFinished = (j: Job) => j.status === "done" || j.status === "error";

const ALLOWED_HOSTS = new Set([
  "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be",
]);

export function parseYouTubeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return ALLOWED_HOSTS.has(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

export const getJob = (id: string) => jobs.get(id);
export const jobsOf = (userId: number) => [...jobs.values()].filter((j) => j.userId === userId);
export const queueFull = (userId: number) => jobsOf(userId).filter((j) => !isFinished(j)).length >= MAX_QUEUE_PER_USER;

export function view(j: Job) {
  return {
    id: j.id, status: j.status, progress: j.progress, title: j.title,
    heavy: j.heavy, error: j.error, filename: j.filename,
  };
}

export async function startJob(userId: number, url: string): Promise<Job> {
  const id = randomUUID();
  const dir = join(ROOT, id);
  await mkdir(dir, { recursive: true });
  const job: Job = { id, userId, url, status: "checking", progress: 0, heavy: false, dir, createdAt: Date.now() };
  jobs.set(id, job);
  probe(job);
  return job;
}

/** Cancel (if running) and remove a job and its files. */
export function removeJob(job: Job) {
  job.cancelled = true;
  if (job.proc?.pid) {
    try { process.kill(-job.proc.pid, "SIGKILL"); } catch { job.proc.kill("SIGKILL"); }
  }
  jobs.delete(job.id);
  rm(job.dir, { recursive: true, force: true }).catch(() => {});
  pump();
}

function spawnYtDlp(args: string[]): Proc | null {
  try {
    // detached = own process group, so cancelling also kills ffmpeg.
    return spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
  } catch (e) {
    // spawn can throw synchronously (e.g. ENOEXEC for a wrong-architecture binary).
    console.error("Could not start yt-dlp:", e);
    return null;
  }
}

function fail(job: Job, msg: string) {
  job.status = "error";
  job.error = msg;
  pump();
}

function errorFrom(text: string): string {
  console.error("yt-dlp failed:\n" + text);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean).reverse();
  const err = lines.find((l) => l.startsWith("ERROR"));
  if (err) return err.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, "").slice(0, 200);
  return lines[0]?.slice(0, 200) || "Falha no download";
}

/** Look up title and duration before queueing, so long videos can be handled separately. */
function probe(job: Job) {
  const p = spawnYtDlp([
    "--no-playlist", "--no-warnings", "--cache-dir", CACHE_DIR, "--js-runtimes", "node",
    "--print", "%(.{title,duration,is_live})j", "--", job.url,
  ]);
  if (!p) return fail(job, "Não foi possível iniciar o yt-dlp no servidor");
  job.proc = p;
  let out = "", err = "";
  p.stdout.on("data", (d: Buffer) => (out += d));
  p.stderr.on("data", (d: Buffer) => (err = (err + d).slice(-2000)));
  p.on("error", () => fail(job, "O yt-dlp não está instalado no servidor"));
  p.on("close", (code) => {
    job.proc = undefined;
    if (job.cancelled) return;
    if (code !== 0) return fail(job, errorFrom(err));
    try {
      const info = JSON.parse(out.trim().split("\n")[0] ?? "") as { title?: string; duration?: number | null; is_live?: boolean };
      if (info.is_live) return fail(job, "Transmissões ao vivo não são suportadas");
      if (typeof info.duration === "number" && info.duration > MAX_DURATION)
        return fail(job, `Vídeo longo demais (máximo ${Math.round(MAX_DURATION / 60)} min)`);
      job.title = info.title;
      job.heavy = !(typeof info.duration === "number" && info.duration <= HEAVY_SECONDS);
      job.status = "queued";
      pump();
    } catch {
      fail(job, "Não foi possível ler as informações do vídeo");
    }
  });
}

/** Start queued jobs in order. A heavy job runs alone and blocks everything behind it until it can. */
function pump() {
  for (const job of jobs.values()) {
    if (job.status !== "queued") continue;
    const running = [...jobs.values()].filter(isRunning);
    const ok = job.heavy
      ? running.length === 0
      : running.length < MAX_CONCURRENT && !running.some((j) => j.heavy);
    if (!ok) break;
    run(job);
  }
}

function run(job: Job) {
  job.status = "downloading";
  const p = spawnYtDlp([
    "--no-playlist", "--no-warnings", "--cache-dir", CACHE_DIR, "--newline",
    "--progress-template", "download:PROG %(progress._percent_str)s",
    "--js-runtimes", "node",
    "--match-filter", `duration<=${MAX_DURATION}`,
    "-f", "bestaudio/best",
    "-x", "--audio-format", "mp3", "--audio-quality", "0",
    "--embed-metadata", "--embed-thumbnail", "--convert-thumbnails", "jpg",
    "--windows-filenames",
    "-o", "%(title).150B.%(ext)s",
    "-P", job.dir,
    "--", job.url,
  ]);
  if (!p) return fail(job, "Não foi possível iniciar o yt-dlp no servidor");
  job.proc = p;
  let errText = "", buf = "";

  const onLine = (line: string) => {
    const m = line.match(/^PROG\s+([\d.]+)%/);
    if (m) job.progress = Math.min(99, Number(m[1]));
    else if (line.includes("[ExtractAudio]") || line.includes("[Metadata]")) job.status = "converting";
  };
  p.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    lines.forEach(onLine);
  });
  p.stderr.on("data", (d: Buffer) => (errText = (errText + d).slice(-2000)));

  p.on("error", () => fail(job, "O yt-dlp não está instalado no servidor"));
  p.on("close", async (code) => {
    job.proc = undefined;
    if (job.cancelled) return;
    try {
      const mp3 = (await readdir(job.dir)).find((f) => f.endsWith(".mp3"));
      if (code === 0 && mp3) {
        job.filename = mp3;
        job.filePath = join(job.dir, mp3);
        job.progress = 100;
        job.status = "done";
        pump();
      } else {
        fail(job, code === 0 ? "Vídeo ignorado (mais longo que o permitido?)" : errorFrom(errText));
      }
    } catch {
      fail(job, "Falha no download");
    }
  });
}

setInterval(() => {
  const now = Date.now();
  for (const j of jobs.values()) if (isFinished(j) && now - j.createdAt > FINISHED_TTL_MS) removeJob(j);
}, 60_000).unref();

// Clear leftovers from a previous run.
rm(ROOT, { recursive: true, force: true }).catch(() => {});
