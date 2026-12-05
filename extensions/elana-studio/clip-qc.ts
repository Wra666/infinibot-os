/**
 * Local ffmpeg motion QC for Seedance 2.5 & Topaz clips.
 *
 * Computes the exact 4 Dec audit metrics:
 *   - resolution, fps, duration, codec, audio presence
 *   - unique frames (frame-to-frame YAVG diff >= 0.3 and >= 0.15)
 *   - alternating pairs (12 fps stutter cadence detector) & odd/even diff ratio
 *   - per-second mean frame diff (s0..s5)
 *   - frozenBody flag (mean diff < 1.0) and lastSecondFreeze flag (last 1.5s < 0.35)
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ClipQcMetrics = {
  file: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  frameCount: number;
  videoCodec: string;
  hasAudio: boolean;
  uniqueFramesAt03: number;
  uniqueFramesAt015: number;
  alternatingPairs: number;
  oddEvenRatio: number;
  overallMeanDiff: number;
  perSecondMeanDiff: number[];
  frozenBody: boolean;
  lastSecondFreeze: boolean;
  cadenceStutterLikely: boolean;
  summary: string;
};

export function parseSignalstatsYavg(output: string): number[] {
  const diffs: number[] = [];
  const regex = /lavfi\.signalstats\.YAVG=([\d.]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const val = Number.parseFloat(match[1]);
    if (Number.isFinite(val)) diffs.push(val);
  }
  return diffs;
}

export function computeMotionStats(params: {
  file: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  videoCodec: string;
  hasAudio: boolean;
  frameDiffs: number[];
}): ClipQcMetrics {
  const diffs = params.frameDiffs;
  const totalTransitions = diffs.length;
  const frameCount = totalTransitions > 0 ? totalTransitions + 1 : 0;

  // Frame 0 counts as unique; each subsequent transition >= threshold counts as a unique frame.
  let uniqueFramesAt03 = frameCount > 0 ? 1 : 0;
  let uniqueFramesAt015 = frameCount > 0 ? 1 : 0;
  for (const d of diffs) {
    if (d >= 0.3) uniqueFramesAt03++;
    if (d >= 0.15) uniqueFramesAt015++;
  }

  let alternatingPairs = 0;
  let oddSum = 0;
  let oddCount = 0;
  let evenSum = 0;
  let evenCount = 0;

  for (let i = 0; i < diffs.length; i++) {
    if (i % 2 === 0) {
      evenSum += diffs[i];
      evenCount++;
    } else {
      oddSum += diffs[i];
      oddCount++;
    }
    if (i > 0) {
      const prevLow = diffs[i - 1] < 0.35;
      const currLow = diffs[i] < 0.35;
      if (prevLow !== currLow) alternatingPairs++;
    }
  }

  const evenMean = evenCount > 0 ? evenSum / evenCount : 0;
  const oddMean = oddCount > 0 ? oddSum / oddCount : 0;
  const oddEvenRatio =
    evenMean > 0.0001 ? Number((oddMean / evenMean).toFixed(3)) : 1;

  const overallMeanDiff =
    totalTransitions > 0
      ? Number((diffs.reduce((a, b) => a + b, 0) / totalTransitions).toFixed(3))
      : 0;

  const fpsInt = Math.max(1, Math.round(params.fps || 24));
  const perSecondMeanDiff: number[] = [];
  for (let start = 0; start < diffs.length; start += fpsInt) {
    const slice = diffs.slice(start, start + fpsInt);
    if (slice.length === 0) continue;
    const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
    perSecondMeanDiff.push(Number(mean.toFixed(3)));
  }

  const tailCount = Math.min(diffs.length, Math.max(1, Math.round(fpsInt * 1.5)));
  const tailSlice = diffs.slice(Math.max(0, diffs.length - tailCount));
  const tailMean =
    tailSlice.length > 0
      ? tailSlice.reduce((a, b) => a + b, 0) / tailSlice.length
      : 0;

  const frozenBody = overallMeanDiff < 1.0;
  const lastSecondFreeze = tailCount > 0 && tailMean < 0.35;
  const cadenceStutterLikely =
    totalTransitions >= 20 && alternatingPairs / totalTransitions > 0.35;

  const flags: string[] = [];
  if (frozenBody) flags.push("LOW_MOTION_FROZEN_BODY");
  if (lastSecondFreeze) flags.push("LAST_1_5S_FREEZE");
  if (cadenceStutterLikely) flags.push("12FPS_STUTTER_CADENCE");
  if (flags.length === 0) flags.push("MOTION_OK");

  const summary =
    `${params.width}x${params.height} ${params.fps.toFixed(1)}fps ${params.durationSec.toFixed(2)}s ` +
    `| unique@0.3 ${uniqueFramesAt03}/${frameCount} | altPairs ${alternatingPairs}/${totalTransitions} ` +
    `| meanDiff ${overallMeanDiff} | ${flags.join(", ")}`;

  return {
    file: params.file,
    width: params.width,
    height: params.height,
    fps: Number(params.fps.toFixed(2)),
    durationSec: Number(params.durationSec.toFixed(2)),
    frameCount,
    videoCodec: params.videoCodec,
    hasAudio: params.hasAudio,
    uniqueFramesAt03,
    uniqueFramesAt015,
    alternatingPairs,
    oddEvenRatio,
    overallMeanDiff,
    perSecondMeanDiff,
    frozenBody,
    lastSecondFreeze,
    cadenceStutterLikely,
    summary,
  };
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 24;
  const [n, d] = raw.split("/").map((v) => Number.parseFloat(v));
  if (Number.isFinite(n) && Number.isFinite(d) && d > 0) return n / d;
  return Number.isFinite(n) && n > 0 ? n : 24;
}

export async function runClipQc(clipPath: string): Promise<ClipQcMetrics> {
  if (!fs.existsSync(clipPath)) {
    throw new Error(`Clip file not found: ${clipPath}`);
  }

  const ffprobeBin = process.env.FFPROBE_BIN?.trim() || "ffprobe";
  const ffmpegBin = process.env.FFMPEG_BIN?.trim() || "ffmpeg";

  let probe: { stdout: string; stderr: string };
  try {
    probe = await execFileAsync(
      ffprobeBin,
      [
        "-v",
        "error",
        "-show_streams",
        "-show_format",
        "-of",
        "json",
        clipPath,
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(
        `ffprobe not found on PATH (FFPROBE_BIN=${ffprobeBin}). Install FFmpeg (e.g. winget install Gyan.FFmpeg) and restart InfiniBot.`,
      );
    }
    throw err;
  }

  const probeJson = JSON.parse(probe.stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const streams = probeJson.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === "video") ?? {};
  const hasAudio = streams.some((s) => s.codec_type === "audio");

  const width = Number(videoStream.width ?? 0);
  const height = Number(videoStream.height ?? 0);
  const fps = parseFrameRate(
    String(videoStream.avg_frame_rate ?? videoStream.r_frame_rate ?? "24/1"),
  );
  const durationSec = Number.parseFloat(
    String(probeJson.format?.duration ?? videoStream.duration ?? "0"),
  );
  const videoCodec = String(videoStream.codec_name ?? "unknown");

  let ff: { stdout: string; stderr: string };
  try {
    ff = await execFileAsync(
      ffmpegBin,
      [
        "-v",
        "error",
        "-i",
        clipPath,
        "-vf",
        "scale=360:-2,tblend=all_mode=difference,signalstats,metadata=mode=print:file=-",
        "-f",
        "null",
        "-",
      ],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(
        `ffmpeg not found on PATH (FFMPEG_BIN=${ffmpegBin}). Install FFmpeg (e.g. winget install Gyan.FFmpeg) and restart InfiniBot.`,
      );
    }
    throw err;
  }

  const frameDiffs = parseSignalstatsYavg(`${ff.stdout}\n${ff.stderr}`);

  return computeMotionStats({
    file: clipPath,
    width,
    height,
    fps,
    durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    videoCodec,
    hasAudio,
    frameDiffs,
  });
}
