import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { mkdir, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type JobStatus = "queued" | "downloading" | "converting" | "done" | "error";

export interface Job {
  id: string;
  userId: number;
  status: JobStatus;
  progress: number;
  error?: string;
  filename?: string;
  filePath?: string;
  dir: string;
  createdAt: number;
}

const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT ?? 2);
const MAX_DURATION = Number(process.env.MAX_DURATION_SECONDS ?? 3600);
const JOB_TTL_MS = 15 * 60_000;
const ROOT = join(tmpdir(), "ytmp3");

const jobs = new Map<string, Job>();
let running = 0;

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
export const hasActiveJob = (userId: number) =>
  [...jobs.values()].some((j) => j.userId === userId && (j.status === "queued" || j.status === "downloading" || j.status === "converting"));
export const isBusy = () => running >= MAX_CONCURRENT;

export async function startJob(userId: number, url: string): Promise<Job> {
  const id = randomUUID();
  const dir = join(ROOT, id);
  await mkdir(dir, { recursive: true });
  const job: Job = { id, userId, status: "queued", progress: 0, dir, createdAt: Date.now() };
  jobs.set(id, job);
  run(job, url);
  return job;
}

function run(job: Job, url: string) {
  running++;
  job.status = "downloading";
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--newline",
    "--progress-template", "download:PROG %(progress._percent_str)s",
    "--js-runtimes", "node",
    "--match-filter", `duration<=${MAX_DURATION}`,
    "-f", "bestaudio/best",
    "-x", "--audio-format", "mp3", "--audio-quality", "0",
    "--embed-metadata", "--embed-thumbnail", "--convert-thumbnails", "jpg",
    "--windows-filenames",
    "-o", "%(title).150B.%(ext)s",
    "-P", job.dir,
    "--", url,
  ];
  let p: ChildProcessByStdio<null, Readable, Readable>;
  try {
    p = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    // spawn can throw synchronously (e.g. ENOEXEC for a wrong-architecture binary).
    running--;
    console.error("Could not start yt-dlp:", e);
    job.status = "error";
    job.error = "Não foi possível iniciar o yt-dlp no servidor";
    return;
  }
  let errText = "";
  let buf = "";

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
  p.stderr.on("data", (d: Buffer) => {
    errText = (errText + d.toString()).slice(-2000);
  });

  const fail = (msg: string) => {
    job.status = "error";
    job.error = msg;
  };

  p.on("error", () => {
    running--;
    fail("O yt-dlp não está instalado no servidor");
  });
  p.on("close", async (code) => {
    running--;
    try {
      const mp3 = (await readdir(job.dir)).find((f) => f.endsWith(".mp3"));
      if (code === 0 && mp3) {
        job.filename = mp3;
        job.filePath = join(job.dir, mp3);
        job.progress = 100;
        job.status = "done";
      } else if (code === 0) {
        fail("Vídeo ignorado (mais longo que o permitido?)");
      } else {
        const last = errText.split("\n").reverse().find((l) => l.startsWith("ERROR"));
        fail(last?.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, "").slice(0, 200) || "Falha no download");
      }
    } catch {
      fail("Falha no download");
    }
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (now - j.createdAt > JOB_TTL_MS && j.status !== "downloading" && j.status !== "converting") {
      jobs.delete(id);
      rm(j.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}, 60_000).unref();

// Clear leftovers from a previous run.
rm(ROOT, { recursive: true, force: true }).catch(() => {});
