/**
 * Image sizes, thumbnails, video posters and transcoding. Sizes of PNG, JPEG, GIF and WebP come
 * from their headers; everything else goes through ffmpeg/ffprobe when they are installed, and
 * is skipped (the original stays downloadable) when they are not.
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, readSync, rmSync, statSync } from "node:fs";

export interface Dimensions {
  width: number;
  height: number;
}

/** Width and height from the first bytes of a PNG, JPEG, GIF or WebP file. */
export function imageDimensions(file: string): Dimensions | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(64 * 1024);
    const length = readSync(fd, head, 0, head.length, 0);
    return parseDimensions(head.subarray(0, length));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function parseDimensions(buf: Buffer): Dimensions | undefined {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length >= 10 && buf.toString("ascii", 0, 3) === "GIF") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) return undefined;
      const marker = buf[offset + 1] as number;
      const size = buf.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      offset += 2 + size;
    }
  }
  return undefined;
}

interface Exec {
  code: number | null;
  stdout: string;
  stderr: string;
}

function exec(command: string, args: string[]): Promise<Exec> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stdout, stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString();
    });
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: error.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe?: string;
  encoders: Set<string>;
}

let probed: Promise<FfmpegTools | undefined> | undefined;

/** ffmpeg (and ffprobe) on PATH, with the encoders it was built with; undefined when missing. */
export function findFfmpeg(): Promise<FfmpegTools | undefined> {
  probed ??= (async () => {
    const ffmpeg = process.env.OCTOSWARM_FFMPEG ?? "ffmpeg";
    const listed = await exec(ffmpeg, ["-hide_banner", "-encoders"]);
    if (listed.code !== 0) return undefined;
    const encoders = new Set<string>();
    for (const line of listed.stdout.split("\n")) {
      const match = /^\s*[VAS][A-Z.]{5}\s+(\S+)/.exec(line);
      if (match) encoders.add(match[1] as string);
    }
    const ffprobe = process.env.OCTOSWARM_FFPROBE ?? "ffprobe";
    const probe = await exec(ffprobe, ["-version"]);
    return { ffmpeg, ffprobe: probe.code === 0 ? ffprobe : undefined, encoders };
  })();
  return probed;
}

/** Tests only: forget the cached ffmpeg lookup. */
export function resetFfmpegCache(): void {
  probed = undefined;
}

/** Thumbnails are this wide at most. */
export const THUMB_WIDTH = 480;

/** A JPEG thumbnail of an image's first frame; false when ffmpeg is missing or fails. */
export async function makeThumbnail(tools: FfmpegTools | undefined, input: string, output: string, seekSeconds?: number): Promise<boolean> {
  if (!tools) return false;
  const seek = seekSeconds && seekSeconds > 0 ? ["-ss", seekSeconds.toFixed(2)] : [];
  const result = await exec(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...seek, "-i", input, "-frames:v", "1", "-vf", `scale='min(${THUMB_WIDTH},iw)':-2`, "-q:v", "4", output]);
  if (result.code === 0 && statSize(output) > 0) return true;
  rmSync(output, { force: true });
  return false;
}

export interface VideoInfo {
  width?: number;
  height?: number;
  durationMs?: number;
  videoCodec?: string;
}

export async function probeVideo(tools: FfmpegTools | undefined, input: string): Promise<VideoInfo> {
  if (!tools?.ffprobe) return {};
  const result = await exec(tools.ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", input]);
  if (result.code !== 0) return {};
  try {
    const parsed = JSON.parse(result.stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; duration?: string }[] };
    const video = parsed.streams?.find((stream) => stream.codec_type === "video");
    const seconds = Number(parsed.format?.duration ?? video?.duration);
    return {
      width: video?.width,
      height: video?.height,
      durationMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined,
      videoCodec: video?.codec_name,
    };
  } catch {
    return {};
  }
}

interface Encoder {
  name: string;
  ext: "mp4" | "webm";
  args: string[];
}

const EVEN = "scale=trunc(iw/2)*2:trunc(ih/2)*2";

/** H.264 MP4 first (plays everywhere), then VP9/VP8 WebM. */
const ENCODERS: Encoder[] = [
  { name: "libx264", ext: "mp4", args: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-vf", EVEN, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"] },
  { name: "libopenh264", ext: "mp4", args: ["-c:v", "libopenh264", "-b:v", "4M", "-pix_fmt", "yuv420p", "-vf", EVEN, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"] },
  { name: "h264_videotoolbox", ext: "mp4", args: ["-c:v", "h264_videotoolbox", "-b:v", "6M", "-pix_fmt", "yuv420p", "-vf", EVEN, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"] },
  { name: "libvpx-vp9", ext: "webm", args: ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "33", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-c:a", "libopus"] },
  { name: "libvpx", ext: "webm", args: ["-c:v", "libvpx", "-b:v", "4M", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libvorbis"] },
];

/**
 * A browser-playable copy of `input` next to `outputBase` (`<outputBase>.mp4` or `.webm`).
 * Returns the file written, or why none was.
 */
export async function transcode(tools: FfmpegTools | undefined, input: string, outputBase: string): Promise<{ file: string; mime: string } | { note: string }> {
  if (!tools) return { note: "ffmpeg is not installed; download the original to watch it" };
  const candidates = ENCODERS.filter((encoder) => tools.encoders.has(encoder.name));
  if (candidates.length === 0) return { note: "ffmpeg has no H.264 or VP9 encoder; download the original to watch it" };
  let last = "";
  for (const encoder of candidates) {
    const output = `${outputBase}.${encoder.ext}`;
    const result = await exec(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, ...encoder.args, output]);
    if (result.code === 0 && statSize(output) > 0) return { file: output, mime: encoder.ext === "mp4" ? "video/mp4" : "video/webm" };
    rmSync(output, { force: true });
    // Retry once without audio: some builds lack the audio encoder this pairing names.
    const silent = await exec(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, ...withoutAudio(encoder.args), "-an", output]);
    if (silent.code === 0 && statSize(output) > 0) return { file: output, mime: encoder.ext === "mp4" ? "video/mp4" : "video/webm" };
    rmSync(output, { force: true });
    last = (silent.stderr || result.stderr).trim().split("\n").pop() ?? "";
  }
  return { note: `transcoding failed${last ? `: ${last.slice(0, 200)}` : ""}; download the original to watch it` };
}

function withoutAudio(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c:a" || args[i] === "-b:a") {
      i++;
      continue;
    }
    out.push(args[i] as string);
  }
  return out;
}

function statSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
