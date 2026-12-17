/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Runs in Discord's main process. Every media file this module touches lives in its own
// temp folder and is referenced by an opaque id, so the renderer can never point it at
// arbitrary paths on disk.

import { ChildProcess, execFile, spawn } from "child_process";
import { randomBytes } from "crypto";
import { app, IpcMainInvokeEvent, net, shell } from "electron";
import { existsSync } from "fs";
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { delimiter, dirname, extname, join } from "path";
import { promisify } from "util";

import type { EncodeLogEntry, EncodeOptions, EncoderName, EncoderPref, EncoderStats, JobStatus, LogEntry, LogStats, ProbeResult, TrackMix, UploadLine, UploadLogEntry } from "./types";

const WORK_DIR = join(tmpdir(), "vencord-videocompressor");
const LOG_DIR = join(app.getPath("userData"), "VideoCompressor");
const LOG_FILE = join(LOG_DIR, "log.jsonl");

const files = new Map<string, string>();

interface Job extends JobStatus {
    proc: ChildProcess | null;
}
const jobs = new Map<string, Job>();

const execFileP = promisify(execFile);
const newId = () => randomBytes(12).toString("hex");

function pathFor(id: string) {
    const p = files.get(id);
    if (!p) throw new Error("Unknown file id");
    return p;
}

// ---------- ffmpeg discovery ----------

const exe = (name: string) => process.platform === "win32" ? `${name}.exe` : name;

function findTool(name: "ffmpeg" | "ffprobe", configuredPath: string) {
    const candidates: string[] = [];
    if (configuredPath) {
        // Accept either the folder or the ffmpeg.exe path itself
        const dir = /\.exe$|ffmpeg$|ffprobe$/i.test(configuredPath) ? dirname(configuredPath) : configuredPath;
        candidates.push(join(dir, exe(name)));
    }
    if (process.platform === "win32") {
        const local = process.env.LOCALAPPDATA ?? "";
        candidates.push(
            join(local, "Microsoft", "WinGet", "Links", exe(name)),
            join(process.env.USERPROFILE ?? "", "scoop", "shims", exe(name)),
            join(process.env.ProgramData ?? "C:\\ProgramData", "chocolatey", "bin", exe(name)),
            join(process.env.ProgramFiles ?? "C:\\Program Files", "ffmpeg", "bin", exe(name)),
            join("C:\\ffmpeg", "bin", exe(name)),
        );
    }
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
        if (dir) candidates.push(join(dir, exe(name)));
    }
    if (process.platform !== "win32") candidates.push(`/usr/bin/${name}`, `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`);

    return candidates.find(c => existsSync(c)) ?? null;
}

function tools(configuredPath: string) {
    const ffmpeg = findTool("ffmpeg", configuredPath);
    const ffprobe = findTool("ffprobe", configuredPath);
    if (!ffmpeg || !ffprobe) throw new Error("ffmpeg/ffprobe not found. Set its folder in the VideoCompressor plugin settings.");
    return { ffmpeg, ffprobe };
}

export function checkFfmpeg(_: IpcMainInvokeEvent, configuredPath: string) {
    try {
        return { ok: true, path: tools(configuredPath).ffmpeg, error: null };
    } catch (e) {
        return { ok: false, path: null, error: String((e as Error).message) };
    }
}

let nvencAvailable: boolean | null = null;
function hasNvenc(ffmpeg: string): Promise<boolean> {
    if (nvencAvailable != null) return Promise.resolve(nvencAvailable);
    return new Promise(resolve => {
        execFile(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=256x256:d=0.2", "-c:v", "h264_nvenc", "-f", "null", "-"],
            { timeout: 15000, windowsHide: true },
            err => resolve(nvencAvailable = !err));
    });
}

async function pickEncoder(pref: EncoderPref, ffmpeg: string): Promise<EncoderName> {
    if (pref !== "auto") return pref;
    return await hasNvenc(ffmpeg) ? "nvenc" : "x264";
}

export async function resolveEncoder(_: IpcMainInvokeEvent, pref: EncoderPref, configuredPath: string) {
    return pickEncoder(pref, tools(configuredPath).ffmpeg);
}

// ---------- temp file handling ----------

export async function cleanupStale() {
    await mkdir(WORK_DIR, { recursive: true });
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of await readdir(WORK_DIR)) {
        const p = join(WORK_DIR, name);
        try {
            if ((await stat(p)).mtimeMs < cutoff) await rm(p, { force: true });
        } catch { }
    }
}

export async function createInput(_: IpcMainInvokeEvent, ext: string) {
    await mkdir(WORK_DIR, { recursive: true });
    const safeExt = /^[a-z0-9]{1,8}$/i.test(ext) ? ext : "bin";
    const id = newId();
    const p = join(WORK_DIR, `${id}-in.${safeExt}`);
    await writeFile(p, new Uint8Array(0));
    files.set(id, p);
    return id;
}

export async function appendInput(_: IpcMainInvokeEvent, id: string, chunk: Uint8Array) {
    await appendFile(pathFor(id), chunk);
}

export async function readChunk(_: IpcMainInvokeEvent, id: string, offset: number, length: number) {
    const fh = await open(pathFor(id), "r");
    try {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    } finally {
        await fh.close();
    }
}

export async function deleteFile(_: IpcMainInvokeEvent, id: string) {
    const p = files.get(id);
    files.delete(id);
    if (p) await rm(p, { force: true }).catch(() => { });
}

// ---------- probing ----------

export function probe(_: IpcMainInvokeEvent, id: string, configuredPath: string): Promise<ProbeResult> {
    const { ffprobe } = tools(configuredPath);
    return new Promise((resolve, reject) => {
        execFile(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", pathFor(id)],
            { maxBuffer: 16 * 1024 * 1024, windowsHide: true },
            (err, stdout) => {
                if (err) return reject(new Error("ffprobe could not read this file. Is it a video?"));
                try {
                    const info = JSON.parse(stdout);
                    const v = info.streams.find((s: any) => s.codec_type === "video" && !s.disposition?.attached_pic);
                    if (!v) return reject(new Error("No video stream found in this file."));
                    const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || "30/1").split("/").map(Number);
                    // Phone videos store rotation as metadata; swap so width/height match what you see
                    const rot = Math.abs(Number(v.tags?.rotate ?? v.side_data_list?.find((s: any) => s.rotation != null)?.rotation ?? 0));
                    const swap = rot === 90 || rot === 270;
                    const audio = info.streams.filter((s: any) => s.codec_type === "audio");
                    resolve({
                        duration: Number(info.format.duration) || Number(v.duration) || 0,
                        width: swap ? v.height : v.width,
                        height: swap ? v.width : v.height,
                        fps: d ? n / d : 30,
                        bitrate: Number(info.format.bit_rate) || 0,
                        videoBitrate: Number(v.bit_rate) || 0,
                        videoCodec: String(v.codec_name ?? ""),
                        audioTracks: audio.map((s: any, i: number) => ({
                            index: i,
                            codec: String(s.codec_name ?? ""),
                            channels: Number(s.channels) || 0,
                            layout: String(s.channel_layout ?? ""),
                            title: String(s.tags?.title ?? s.tags?.handler_name ?? "").replace(/^.*handler.*$/i, "").trim(),
                            language: String(s.tags?.language ?? "").replace(/^und$/, ""),
                            isDefault: !!s.disposition?.default,
                        })),
                    });
                } catch (e) {
                    reject(e);
                }
            });
    });
}

// ---------- thumbnails & audio preview ----------

function grabFrame(ffmpeg: string, input: string, time: number, height: number): Promise<string | null> {
    return new Promise(resolve => {
        execFile(ffmpeg, [
            "-hide_banner", "-loglevel", "error", "-ss", time.toFixed(3), "-i", input,
            "-frames:v", "1", "-vf", `scale=-2:${height}`, "-q:v", "6", "-f", "image2pipe", "-c:v", "mjpeg", "-"
        ], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024, windowsHide: true, timeout: 20000 },
        (err, stdout) => resolve(err || !stdout.length ? null : `data:image/jpeg;base64,${stdout.toString("base64")}`));
    });
}

/** Evenly spaced frames for the trim timeline, as data URLs (null where a frame failed). */
export async function thumbnails(_: IpcMainInvokeEvent, id: string, duration: number, count: number, height: number, configuredPath: string) {
    const { ffmpeg } = tools(configuredPath);
    const input = pathFor(id);
    const times = Array.from({ length: count }, (_, i) => (i + 0.5) * duration / count);
    const out: (string | null)[] = new Array(count).fill(null);
    let next = 0;
    // 4 at a time: fast keyframe seeks, without hammering the disk
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (next < count) {
            const i = next++;
            out[i] = await grabFrame(ffmpeg, input, times[i], height);
        }
    }));
    return out;
}

function audioGraph(tracks: TrackMix[]) {
    if (!tracks.length) return null;
    const parts = tracks.map((t, i) => `[0:a:${t.index}]volume=${t.volume.toFixed(3)},aformat=channel_layouts=stereo[a${i}]`);
    if (tracks.length === 1) return parts[0].replace(/\[a0\]$/, "[aout]");
    return `${parts.join(";")};${tracks.map((_, i) => `[a${i}]`).join("")}amix=inputs=${tracks.length}:normalize=0:duration=longest[aout]`;
}

/** Renders the chosen audio mix for the whole file, so the trim preview can play it in sync. */
export function renderAudioPreview(_: IpcMainInvokeEvent, id: string, tracks: TrackMix[], configuredPath: string) {
    const { ffmpeg } = tools(configuredPath);
    const graph = audioGraph(tracks);
    if (!graph) throw new Error("No audio tracks selected");
    const outId = newId();
    const out = join(WORK_DIR, `${outId}-preview.ogg`);
    files.set(outId, out);
    return new Promise<{ id: string; size: number; }>((resolve, reject) => {
        execFile(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", pathFor(id), "-filter_complex", graph, "-map", "[aout]", "-vn", "-c:a", "libopus", "-b:a", "96k", out],
            { windowsHide: true, maxBuffer: 1024 * 1024 },
            async (err, _o, stderr) => {
                if (err) {
                    files.delete(outId);
                    return reject(new Error(`Couldn't render the audio preview: ${String(stderr).trim().split("\n").pop()}`));
                }
                resolve({ id: outId, size: (await stat(out)).size });
            });
    });
}

// ---------- logging ----------

async function appendLog(entry: LogEntry) {
    try {
        await mkdir(LOG_DIR, { recursive: true });
        await appendFile(LOG_FILE, JSON.stringify(entry) + "\n");
    } catch { }
}

async function readLog(): Promise<LogEntry[]> {
    try {
        return (await readFile(LOG_FILE, "utf8")).split("\n").filter(Boolean).flatMap(l => {
            try { return [JSON.parse(l)]; } catch { return []; }
        });
    } catch {
        return [];
    }
}

export async function logUpload(_: IpcMainInvokeEvent, entry: Omit<UploadLogEntry, "kind" | "time">) {
    await appendLog({ kind: "upload", time: Date.now(), ...entry });
}

const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2 : 1;
};

export async function getStats(): Promise<LogStats> {
    const log = await readLog();
    const encodes = log.filter((e): e is EncodeLogEntry => e.kind === "encode");
    const encoders: LogStats["encoders"] = {};
    for (const name of ["nvenc", "x264"] as EncoderName[]) {
        // Calibrate on the 20 most recent first attempts that weren't capped by the source bitrate
        const first = encodes.filter(e => e.encoder === name && e.attempt === 0 && !e.cappedBySource).slice(-20);
        if (!first.length) continue;
        const stats: EncoderStats = {
            samples: first.length,
            medianRatio: median(first.map(e => e.ratio)),
            firstTryRate: first.filter(e => e.fits).length / first.length,
        };
        encoders[name] = stats;
    }

    const lines = new Map<number, UploadLine>();
    for (const u of log.filter((e): e is UploadLogEntry => e.kind === "upload")) {
        const line = lines.get(u.limitBytes) ?? { limitBytes: u.limitBytes, limitLabel: u.limitLabel, largestAccepted: null, smallestRejected: null, uploads: 0 };
        line.uploads++;
        line.limitLabel = u.limitLabel;
        if (u.ok) line.largestAccepted = Math.max(line.largestAccepted ?? 0, u.size);
        else if (u.code === 40005) line.smallestRejected = Math.min(line.smallestRejected ?? Infinity, u.size);
        lines.set(u.limitBytes, line);
    }

    return { logPath: LOG_FILE, encodes: encodes.length, encoders, uploadLines: [...lines.values()] };
}

export async function openLogFolder() {
    await mkdir(LOG_DIR, { recursive: true });
    await shell.openPath(LOG_DIR);
}

export async function clearLog() {
    await rm(LOG_FILE, { force: true });
}

// ---------- encoding ----------

function runFfmpeg(job: Job, ffmpeg: string, args: string[], duration: number, from: number, span: number) {
    return new Promise<void>((resolve, reject) => {
        const proc = spawn(ffmpeg, ["-hide_banner", "-y", "-nostats", "-progress", "pipe:1", ...args], { windowsHide: true });
        job.proc = proc;
        let stderr = "";
        proc.stdout.on("data", (d: Buffer) => {
            const m = /out_time_us=(\d+)/g;
            let last: RegExpExecArray | null = null, cur: RegExpExecArray | null;
            const s = d.toString();
            while ((cur = m.exec(s))) last = cur;
            if (last && duration > 0) {
                const frac = Math.min(1, Number(last[1]) / 1e6 / duration);
                job.progress = from + frac * span;
            }
        });
        proc.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
        proc.on("error", reject);
        proc.on("close", code => {
            job.proc = null;
            if (job.cancelled) reject(new Error("Cancelled"));
            else if (code === 0) resolve();
            else reject(new Error(`ffmpeg failed (code ${code}): ${stderr.trim().split("\n").slice(-3).join(" | ")}`));
        });
    });
}

async function encode(job: Job, o: EncodeOptions) {
    const { ffmpeg } = tools(o.ffmpegPath);
    const input = pathFor(o.inputId);
    const encoder = await pickEncoder(o.encoder, ffmpeg);
    job.encoder = encoder;

    const outId = newId();
    const out = join(WORK_DIR, `${outId}-out.mp4`);
    files.set(outId, out);

    const v: string[] = [];
    if (o.scaleShortSide) v.push(o.portrait ? `scale=${o.scaleShortSide}:-2` : `scale=-2:${o.scaleShortSide}`);
    if (o.fps) v.push(`fps=${o.fps}`);
    v.push("format=yuv420p");
    const audio = o.audioKbps > 0 ? audioGraph(o.audioTracks) : null;
    const videoGraph = `[0:v:0]${v.join(",")}[vout]`;
    const graph = videoGraph + (audio ? `;${audio}` : "");

    const inputArgs = ["-ss", o.start.toFixed(3), "-i", input, "-t", o.duration.toFixed(3)];
    const common = ["-filter_complex", graph, "-map", "[vout]", "-map_metadata", "-1"];
    // x264 pass 1 writes no audio, and ffmpeg rejects a graph with an unconnected [aout]
    const videoOnly = ["-filter_complex", videoGraph, "-map", "[vout]", "-map_metadata", "-1"];
    const audioOut = audio ? ["-map", "[aout]", "-c:a", "aac", "-b:a", `${o.audioKbps}k`, "-ac", "2"] : ["-an"];

    let videoKbps = o.videoKbps;
    // Up to 3 attempts: if the result overshoots the limit, scale the bitrate down and retry
    for (let attempt = 0; attempt < 3; attempt++) {
        job.attempts = attempt + 1;
        const t0 = Date.now();
        const rate = ["-b:v", `${videoKbps}k`, "-maxrate", `${Math.round(videoKbps * 1.5)}k`, "-bufsize", `${videoKbps * 2}k`];
        const label = attempt ? ` (retry ${attempt})` : "";

        if (encoder === "nvenc") {
            job.stage = `Compressing on GPU${label}`;
            await runFfmpeg(job, ffmpeg, [
                ...inputArgs, ...common,
                "-c:v", "h264_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-multipass", "fullres", ...rate,
                ...audioOut, "-movflags", "+faststart", out
            ], o.duration, 0, 1);
        } else {
            const passlog = join(WORK_DIR, `${outId}-pass`);
            job.stage = `Analyzing (pass 1 of 2)${label}`;
            await runFfmpeg(job, ffmpeg, [
                ...inputArgs, ...videoOnly,
                "-c:v", "libx264", "-preset", "medium", ...rate, "-pass", "1", "-passlogfile", passlog,
                "-an", "-f", "mp4", process.platform === "win32" ? "NUL" : "/dev/null"
            ], o.duration, 0, 0.5);
            job.stage = `Compressing (pass 2 of 2)${label}`;
            await runFfmpeg(job, ffmpeg, [
                ...inputArgs, ...common,
                "-c:v", "libx264", "-preset", "medium", ...rate, "-pass", "2", "-passlogfile", passlog,
                ...audioOut, "-movflags", "+faststart", out
            ], o.duration, 0.5, 0.5);
            for (const f of await readdir(WORK_DIR)) {
                if (f.startsWith(`${outId}-pass`)) await rm(join(WORK_DIR, f), { force: true }).catch(() => { });
            }
        }

        const size = (await stat(out)).size;
        const predictedBytes = (videoKbps + (audio ? o.audioKbps : 0)) * 125 * o.duration;
        await appendLog({
            kind: "encode",
            time: Date.now(),
            encoder,
            attempt,
            duration: o.duration,
            outputShortSide: o.scaleShortSide,
            fps: o.fps,
            videoKbps,
            audioKbps: audio ? o.audioKbps : 0,
            audioTracks: o.audioTracks.length,
            targetBytes: o.targetBytes,
            predictedBytes: Math.round(predictedBytes),
            actualBytes: size,
            ratio: +(size / predictedBytes).toFixed(4),
            fits: size <= o.targetBytes,
            cappedBySource: o.cappedBySource,
            calibration: o.calibration,
            seconds: +((Date.now() - t0) / 1000).toFixed(1),
        });

        job.outputSize = size;
        if (size <= o.targetBytes) {
            job.outputId = outId;
            return;
        }
        videoKbps = Math.max(50, Math.floor(videoKbps * (o.targetBytes / size) * 0.92));
        job.progress = 0;
    }
    files.delete(outId);
    await rm(out, { force: true }).catch(() => { });
    throw new Error("Couldn't get the video under the size limit. Try trimming it shorter.");
}

export function startEncode(_: IpcMainInvokeEvent, opts: EncodeOptions) {
    const id = newId();
    const job: Job = { proc: null, progress: 0, stage: "Starting", done: false, cancelled: false, error: null, outputId: null, outputSize: 0, encoder: null, attempts: 0 };
    jobs.set(id, job);
    encode(job, opts)
        .catch(e => { job.error = String((e as Error).message ?? e); })
        .finally(() => { job.done = true; });
    return id;
}

export function getJob(_: IpcMainInvokeEvent, id: string): JobStatus | null {
    const j = jobs.get(id);
    if (!j) return null;
    const { proc, ...rest } = j;
    if (j.done) jobs.delete(id);
    return rest;
}

export function cancelJob(_: IpcMainInvokeEvent, id: string) {
    const j = jobs.get(id);
    if (!j) return;
    j.cancelled = true;
    j.proc?.kill();
}

// ---------- /share: posts on X and pins on Pinterest ----------
// Main process: it may fetch from X's and Pinterest's servers (the chat window may not).

export interface Media {
    url: string;
    /** File name to post it under */
    name: string;
    /** MIME type */
    type: string;
    /** A GIF on X, which X only has as an MP4 */
    gif: boolean;
}

/** X's and Pinterest's own servers for media files. Nothing else is ever downloaded. */
const MEDIA_HOSTS = ["video.twimg.com", "pbs.twimg.com", "v1.pinimg.com", "v.pinimg.com", "i.pinimg.com"];
/** Above this a file is refused: it would not fit in a Discord message anyway */
const MAX_BYTES = 500 * 1024 * 1024;
/** Free Discord's upload limit. A converted GIF over this is made smaller, or left as the MP4. */
const GIF_MAX_BYTES = 10 * 1024 * 1024;
const TYPES: Record<string, string> = { mp4: "video/mp4", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

/** The key X's embed service expects next to a post id */
function token(id: string) {
    return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

function extension(url: string) {
    return /\.(\w{2,4})$/.exec(new URL(url).pathname)?.[1].toLowerCase() ?? "";
}

/**
 * The original files of a post's media, looked up through the service X runs for embedded posts
 * (no login needed). A video is its highest-quality version. A GIF comes as an MP4: X converts
 * every GIF when it is posted and keeps no GIF file; download() can convert it back.
 */
export async function findMedia(_: IpcMainInvokeEvent, id: string): Promise<Media[]> {
    if (!/^\d{1,20}$/.test(id)) throw new Error("That isn't a link to a post on X.");
    const res = await net.fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token(id)}`);
    if (res.status === 404) throw new Error("X has no such post (deleted, or from a private account).");
    if (!res.ok) throw new Error(`X answered with error ${res.status}.`);
    const post = await res.json();
    if (post?.__typename === "TweetTombstone") throw new Error("X doesn't show this post without a login (age-restricted or removed).");

    // A post without media of its own may quote one that has some
    const details: any[] = post?.mediaDetails?.length ? post.mediaDetails : post?.quoted_tweet?.mediaDetails ?? [];
    const author: string = String(post?.user?.screen_name ?? "x").replace(/\W/g, "");
    const media: Media[] = [];
    for (const m of details) {
        let url: string | undefined;
        if (m.type === "photo") {
            // "orig" is the file as it was uploaded; the plain address gives a smaller copy
            const ext = extension(m.media_url_https) || "jpg";
            url = `${String(m.media_url_https).replace(/\.\w+$/, "")}?format=${ext}&name=orig`;
            media.push({ url, name: `${author}-${id}-${media.length + 1}.${ext}`, type: TYPES[ext] ?? "image/jpeg", gif: false });
        } else if (m.type === "video" || m.type === "animated_gif") {
            const best = (m.video_info?.variants ?? [])
                .filter((v: any) => v.content_type === "video/mp4")
                .sort((a: any, b: any) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
            if (best?.url) media.push({ url: best.url, name: `${author}-${id}-${media.length + 1}.mp4`, type: "video/mp4", gif: m.type === "animated_gif" });
        }
    }
    return media;
}

/**
 * The pin a pin.it short link leads to. Its redirects are followed by hand: net.fetch follows
 * them too, but in Electron its answer doesn't say where it ended up.
 */
function followShortLink(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const req = net.request({ url, redirect: "manual" });
        req.on("redirect", (_status, _method, to) => {
            if (new URL(to).pathname.startsWith("/pin/")) {
                resolve(to);
                req.abort();
            } else req.followRedirect();
        });
        req.on("response", () => {
            reject(new Error("That isn't a link to a pin."));
            req.abort();
        });
        req.on("error", reject);
        req.end();
    });
}

/** The pin id in a link to Pinterest. A pin.it short link is followed to the pin it stands for. */
async function pinId(link: string) {
    const url = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
    if (url.hostname === "pin.it") {
        if (!/^\/[A-Za-z0-9]+\/?$/.test(url.pathname)) throw new Error("That isn't a link to a pin.");
        return pinId(await followShortLink(`https://pin.it${url.pathname}`));
    }
    if (!/(^|\.)pinterest\.[a-z.]+$/.test(url.hostname)) throw new Error("That isn't a link to a pin.");
    // /pin/123/ or /pin/some-title--123/
    const id = /^\/pin\/(?:[^/]*--)?(\d{5,20})(?:\/|$)/.exec(url.pathname)?.[1];
    if (!id) throw new Error("That isn't a link to a pin.");
    return id;
}

/** The MP4 with the largest picture in one of Pinterest's video_list objects */
function bestMp4(list: Record<string, any> | undefined): string | undefined {
    return Object.values(list ?? {})
        .filter(v => /\.mp4(\?|$)/.test(v?.url ?? ""))
        .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
}

/**
 * The files of a pin, looked up through the service Pinterest runs for its embed widgets (no
 * login needed): its video as an MP4, its GIF as the GIF file, or its image. A multi-page pin
 * gives every page's video or image.
 */
export async function findPinMedia(_: IpcMainInvokeEvent, link: string): Promise<Media[]> {
    const id = await pinId(link);
    const res = await net.fetch(`https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${id}`);
    if (!res.ok) throw new Error(`Pinterest answered with error ${res.status}.`);
    const pin = (await res.json())?.data?.[0];
    if (!pin) throw new Error("Pinterest has no such pin (deleted, or private).");

    const urls: string[] = [];
    const video = bestMp4(pin.videos?.video_list);
    if (video) urls.push(video);
    else if (pin.embed?.type === "gif" && pin.embed.src) urls.push(pin.embed.src);
    else for (const page of pin.story_pin_data?.pages ?? [])
        for (const block of page?.blocks ?? []) {
            const url = bestMp4(block?.video?.video_list) ?? block?.image?.images?.originals?.url;
            if (url) urls.push(url);
        }
    // A plain image pin: the widget only lists smaller copies; the original sits next to them
    if (!urls.length && pin.images?.["564x"]?.url) urls.push(String(pin.images["564x"].url).replace("/564x/", "/originals/"));

    return urls.map((url, i) => {
        const ext = extension(url) || "jpg";
        return { url, name: `pinterest-${id}${urls.length > 1 ? `-${i + 1}` : ""}.${ext}`, type: TYPES[ext] ?? "image/jpeg", gif: false };
    });
}

/**
 * X's MP4 of a GIF, turned back into a GIF file with ffmpeg, so Discord shows it as a GIF (looping,
 * no player). A GIF is many times larger than the MP4: one over Discord's free limit is made
 * again at half the width and frame rate. Null if there is no ffmpeg or it is still too large,
 * and then the MP4 is posted.
 */
async function toGif(mp4: Uint8Array, configuredPath: string): Promise<Uint8Array | null> {
    const ffmpeg = findTool("ffmpeg", configuredPath);
    if (!ffmpeg) return null;
    const dir = await mkdtemp(join(tmpdir(), "sharemedia-"));
    try {
        await writeFile(join(dir, "in.mp4"), mp4);
        // The quotes keep ffmpeg from reading the comma inside min() as the end of the filter
        for (const shape of ["fps='min(source_fps,30)'", "fps='min(source_fps,15)',scale=iw/2:-2:flags=lanczos"]) {
            // A palette made from this clip's own colours looks far better than GIF's default one
            const filter = `${shape},split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
            await execFileP(ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", "-i", "in.mp4", "-filter_complex", filter, "-loop", "0", "out.gif"],
                { cwd: dir, windowsHide: true, timeout: 120_000 });
            const gif = await readFile(join(dir, "out.gif"));
            if (gif.length <= GIF_MAX_BYTES) return new Uint8Array(gif);
        }
        return null;
    } catch {
        return null;
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => { });
    }
}

/**
 * Downloads one media file found by findMedia. With `asGif`, an MP4 is converted to a GIF where
 * that is possible; `gif` in the answer says whether the data is one.
 */
export async function download(_: IpcMainInvokeEvent, url: string, asGif: boolean, configuredPath: string): Promise<{ data: Uint8Array; gif: boolean; }> {
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" || !MEDIA_HOSTS.includes(hostname)) throw new Error("Not a media file on X or Pinterest.");
    let res = await net.fetch(url);
    // A pin's original image may be a different type than its smaller copies; the largest copy will do then
    if (res.status === 403 && url.includes("i.pinimg.com/originals/")) res = await net.fetch(url.replace("/originals/", "/736x/"));
    if (!res.ok) throw new Error(`The server answered with error ${res.status} for the file.`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("The file is over 500 MB.");
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length > MAX_BYTES) throw new Error("The file is over 500 MB.");
    const gif = asGif ? await toGif(data, configuredPath) : null;
    return gif ? { data: gif, gif: true } : { data, gif: false };
}

// ---------- /share: everything else, with yt-dlp (YouTube, TikTok, Instagram, Reddit, Twitch...) ----------

const YTDLP_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
/** The plugin's own copy, downloaded on first use when yt-dlp isn't installed */
const OWN_YTDLP = join(LOG_DIR, exe("yt-dlp"));

function findYtDlp() {
    const candidates = [OWN_YTDLP];
    if (process.platform === "win32") {
        candidates.push(
            join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WinGet", "Links", exe("yt-dlp")),
            join(process.env.USERPROFILE ?? "", "scoop", "shims", exe("yt-dlp")),
            join(process.env.ProgramData ?? "C:\\ProgramData", "chocolatey", "bin", exe("yt-dlp")),
        );
    }
    for (const dir of (process.env.PATH ?? "").split(delimiter)) if (dir) candidates.push(join(dir, exe("yt-dlp")));
    if (process.platform !== "win32") candidates.push("/usr/bin/yt-dlp", "/usr/local/bin/yt-dlp", "/opt/homebrew/bin/yt-dlp");
    return candidates.find(c => existsSync(c)) ?? null;
}

let fetchingYtDlp: Promise<string> | null = null;

/** yt-dlp: an installed one, or the plugin's own copy, fetched from yt-dlp's releases the first time */
function ytDlp(): Promise<string> {
    const found = findYtDlp();
    if (found) return Promise.resolve(found);
    if (process.platform !== "win32") return Promise.reject(new Error("yt-dlp not found. Install it with your package manager."));
    return fetchingYtDlp ??= (async () => {
        const res = await net.fetch(YTDLP_URL);
        if (!res.ok) throw new Error(`Could not download yt-dlp (error ${res.status}).`);
        await mkdir(LOG_DIR, { recursive: true });
        await writeFile(`${OWN_YTDLP}.part`, new Uint8Array(await res.arrayBuffer()));
        await rename(`${OWN_YTDLP}.part`, OWN_YTDLP);
        return OWN_YTDLP;
    })().finally(() => { fetchingYtDlp = null; });
}

/** The last error yt-dlp printed, without its prefix */
function ytDlpError(stderr: string) {
    const lines = stderr.split(/\r?\n/).filter(l => l.startsWith("ERROR:"));
    return (lines.pop() ?? stderr.trim().split(/\r?\n/).pop() ?? "").replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, "");
}

/** How far each /share download has got, by the job name the renderer passed: "video 42%" and so on */
const progress = new Map<string, string>();

export function ytDlpProgress(_: IpcMainInvokeEvent, job: string) {
    return progress.get(job) ?? "";
}

function runYtDlp(ytdlp: string, args: string[], job?: string) {
    return new Promise<string>((resolve, reject) => {
        const proc = spawn(ytdlp, args, { windowsHide: true });
        let out = "", err = "", lineBuf = "";
        const timer = setTimeout(() => proc.kill(), 15 * 60_000);
        const onLine = (line: string) => {
            const m = /^VCP (\S+) +([\d.]+)%/.exec(line.trim());
            if (m) { if (job) progress.set(job, `${m[1] === "none" ? "audio" : "video"} ${Math.floor(+m[2])}%`); return true; }
            if (job && /\[Merger\]|\[VideoConvertor\]|\[FixupM3u8\]/.test(line)) progress.set(job, "merge");
            return false;
        };
        proc.stdout.on("data", d => {
            lineBuf += d;
            const lines = lineBuf.split(/\r?\n|\r/);
            lineBuf = lines.pop()!;
            for (const l of lines) if (!onLine(l)) out += l + "\n";
        });
        proc.stderr.on("data", d => {
            err += d;
            String(d).split(/\r?\n|\r/).forEach(onLine);
            if (err.length > 1 << 20) err = err.slice(-(1 << 19));
        });
        proc.on("error", e => { clearTimeout(timer); reject(e); });
        proc.on("close", code => {
            clearTimeout(timer);
            if (lineBuf && !onLine(lineBuf)) out += lineBuf;
            if (code === 0) resolve(out);
            else reject(new Error(ytDlpError(err) || `yt-dlp stopped (code ${code}).`));
        });
    });
}

/** Browsers yt-dlp can take cookies from, where their profiles are on Windows. Firefox's always work. */
const BROWSERS: [string, string][] = [
    ["firefox", join(process.env.APPDATA ?? "", "Mozilla", "Firefox", "Profiles")],
    ["edge", join(process.env.LOCALAPPDATA ?? "", "Microsoft", "Edge", "User Data")],
    ["chrome", join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "User Data")],
    ["brave", join(process.env.LOCALAPPDATA ?? "", "BraveSoftware", "Brave-Browser", "User Data")],
    ["vivaldi", join(process.env.LOCALAPPDATA ?? "", "Vivaldi", "User Data")],
    ["opera", join(process.env.APPDATA ?? "", "Opera Software", "Opera Stable")],
];

/**
 * Downloads the video a link points to with yt-dlp, as an MP4 Discord can play (H.264 where the
 * site has it, at most 1080p), into the compressor's temp folder. The answer's id works like
 * createInput's: it can be read with readChunk, or opened in the compressor without copying.
 *
 * `cookies`: "off", "auto" (first without, then with each installed browser's cookies, for videos
 * a site only shows to people logged in or that it blocks as a bot), or one browser's name.
 */
export async function fetchWithYtDlp(_: IpcMainInvokeEvent, link: string, configuredPath: string, cookies: string, job: string) {
    try {
        return await fetchWithYtDlpInner(link, configuredPath, cookies, job);
    } finally {
        progress.delete(job);
    }
}

async function fetchWithYtDlpInner(link: string, configuredPath: string, cookies: string, job: string) {
    if (!/^https?:\/\/\S+$/i.test(link)) throw new Error("That isn't a link.");
    const { ffmpeg } = tools(configuredPath);
    const ytdlp = await ytDlp();
    await mkdir(WORK_DIR, { recursive: true });
    const id = newId();
    const args = (browser: string | null) => [
        "--no-playlist", "--no-warnings", "--no-simulate", "--color", "no_color",
        // One line per update, which the renderer shows as a bar; vcodec "none" means the audio part
        "--progress", "--newline", "--progress-template", "download:VCP %(info.vcodec)s %(progress._percent_str)s",
        "-f", "bv*+ba/b",
        "-S", "res:1080,vcodec:h264,acodec:aac,ext:mp4:m4a",
        "--merge-output-format", "mp4",
        "--max-filesize", "500M",
        "--ffmpeg-location", ffmpeg,
        // YouTube needs a JavaScript runtime; these are used when installed (deno is yt-dlp's default)
        "--js-runtimes", "deno", "--js-runtimes", "node",
        ...(browser ? ["--cookies-from-browser", browser] : []),
        "--print", "before_dl:%(title)s",
        "--print", "after_move:filepath",
        "-o", join(WORK_DIR, `${id}-in.%(ext)s`),
        "--", link,
    ];
    const tries: (string | null)[] =
        cookies === "auto" ? [null, ...BROWSERS.filter(([, dir]) => existsSync(dir)).map(([name]) => name)]
            : [cookies === "off" ? null : cookies];

    let out: string | null = null;
    let firstError: unknown = null;
    for (const browser of tries) {
        try {
            out = await runYtDlp(ytdlp, args(browser), job);
            break;
        } catch (e) {
            firstError ??= e;
            // Sites change often and yt-dlp keeps up; the plugin's own copy can update itself and try again
            if (browser === tries[0] && ytdlp === OWN_YTDLP) {
                await runYtDlp(ytdlp, ["-U"]).catch(() => { });
                try {
                    out = await runYtDlp(ytdlp, args(browser), job);
                    break;
                } catch { }
            }
        }
    }
    if (out == null) throw firstError;
    const [title = "video", path = ""] = out.trim().split(/\r?\n/);
    if (!path || !existsSync(path) || !path.startsWith(WORK_DIR)) throw new Error("yt-dlp didn't save a video (over 500 MB, or the link has none).");
    files.set(id, path);
    const name = `${title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, "").trim().slice(0, 80) || "video"}.${extname(path).slice(1) || "mp4"}`;
    return { id, name, size: (await stat(path)).size };
}
