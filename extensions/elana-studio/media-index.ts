/**
 * Local public media indexer, read-only IG analytics reader, and Range-capable
 * HTTP media streamer for Elana Studio (desktop + tablet over Tailscale).
 *
 * Security invariant:
 *   Every served or indexed file passes assertPublicMediaPath so _patreon-nsfw,
 *   _archive, and path-traversal attempts are hard-denied in code.
 */
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { assertPublicMediaPath } from "./guards.js";
import type { ElanaStudioConfig } from "./higgsfield.js";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv"]);

export type ElanaMediaAsset = {
  name: string;
  fullPath: string;
  url: string;
  kind: "still" | "carousel" | "video_480p" | "video_upscaled" | "video_other" | "caption";
  sizeBytes: number;
  mtimeMs: number;
  sourceRoot: "drive_queue" | "forge_output";
  captionText?: string;
};

export type LocalElqFolder = {
  elqId: string;
  elqNum: number;
  character: string;
  mediaType: "REEL" | "STILL" | "CAROUSEL" | "UNKNOWN";
  folderName: string;
  folderPath: string;
  assets: ElanaMediaAsset[];
};

const ELQ_DIR_RE = /^ELQ-(\d+)\s+(.+?)(?:\s*-\s*(STILL|REEL|CAROUSEL))?$/i;

function classifyAsset(
  name: string,
  ext: string,
  folderType: LocalElqFolder["mediaType"],
): ElanaMediaAsset["kind"] | null {
  const lower = name.toLowerCase();
  if (ext === ".txt") return "caption";
  if (IMAGE_EXTS.has(ext)) {
    if (folderType === "CAROUSEL" || /^0?\d+[_-]/.test(name)) return "carousel";
    return "still";
  }
  if (VIDEO_EXTS.has(ext)) {
    if (lower.includes("480p")) return "video_480p";
    if (
      lower.includes("1080p") ||
      lower.includes("2160p") ||
      lower.includes("topaz") ||
      lower.includes("60fps") ||
      lower.includes("120fps") ||
      lower.includes("upscale")
    ) {
      return "video_upscaled";
    }
    return "video_other";
  }
  return null;
}

export function buildMediaUrl(fullPath: string): string {
  return `/plugins/elana-studio/media?path=${encodeURIComponent(fullPath)}`;
}

function scanAssetsInDir(
  dirPath: string,
  folderType: LocalElqFolder["mediaType"],
  sourceRoot: ElanaMediaAsset["sourceRoot"],
  allowedRoots: string[],
): ElanaMediaAsset[] {
  if (!fs.existsSync(dirPath)) return [];
  const out: ElanaMediaAsset[] = [];

  const scanSub = (sub: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(sub, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const lower = ent.name.toLowerCase();
      if (
        lower === "_old" ||
        lower === "_settings" ||
        lower === "_patreon-nsfw" ||
        lower === "_archive" ||
        lower === "#posted"
      ) {
        continue;
      }
      const full = path.join(sub, ent.name);
      if (ent.isDirectory()) {
        if (depth < 1 && (lower === "00_final" || lower === "02_finish-takes" || lower === "03_clips" || lower === "_alts")) {
          scanSub(full, depth + 1);
        }
        continue;
      }
      const ext = path.extname(ent.name).toLowerCase();
      const kind = classifyAsset(ent.name, ext, folderType);
      if (!kind) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }

      if (kind === "caption") {
        let captionText = "";
        try {
          captionText = fs.readFileSync(full, "utf8").trim().slice(0, 500);
        } catch {
          // ignore
        }
        out.push({
          name: ent.name,
          fullPath: full,
          url: "",
          kind,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          sourceRoot,
          captionText,
        });
        continue;
      }

      // Verify every media path passes the public-only guard.
      try {
        assertPublicMediaPath(
          full,
          IMAGE_EXTS.has(ext) ? "image" : "video",
          allowedRoots,
          { checkExists: false },
        );
      } catch {
        continue;
      }

      out.push({
        name: ent.name,
        fullPath: full,
        url: buildMediaUrl(full),
        kind,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        sourceRoot,
      });
    }
  };

  scanSub(dirPath, 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function scanLocalElqFolders(cfg: ElanaStudioConfig): LocalElqFolder[] {
  const allowedRoots = [cfg.publicQueueRoot, cfg.publicOutputRoot];
  const byElq = new Map<string, LocalElqFolder>();

  const scanRoot = (rootDir: string, sourceRoot: ElanaMediaAsset["sourceRoot"]) => {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith("#") || ent.name.startsWith("_")) continue;
      const m = ELQ_DIR_RE.exec(ent.name.trim());
      if (!m) continue;
      const num = Number.parseInt(m[1], 10);
      const elqId = `ELQ-${num}`;
      const character = m[2].trim();
      const mediaType = (m[3]?.toUpperCase() as LocalElqFolder["mediaType"]) || "UNKNOWN";
      const fullPath = path.join(rootDir, ent.name);
      const assets = scanAssetsInDir(fullPath, mediaType, sourceRoot, allowedRoots);

      const existing = byElq.get(elqId);
      if (!existing) {
        byElq.set(elqId, {
          elqId,
          elqNum: num,
          character,
          mediaType,
          folderName: ent.name,
          folderPath: fullPath,
          assets,
        });
      } else {
        const seen = new Set(existing.assets.map((a) => a.name.toLowerCase()));
        for (const a of assets) {
          if (!seen.has(a.name.toLowerCase())) {
            existing.assets.push(a);
            seen.add(a.name.toLowerCase());
          }
        }
        if (existing.mediaType === "UNKNOWN" && mediaType !== "UNKNOWN") {
          existing.mediaType = mediaType;
        }
      }
    }
  };

  // Drive queue takes priority as primary display source, then Forge output fills in clips/finals.
  scanRoot(cfg.publicQueueRoot, "drive_queue");
  scanRoot(cfg.publicOutputRoot, "forge_output");

  return [...byElq.values()].sort((a, b) => b.elqNum - a.elqNum);
}

export function countReadyReels(readyRoot: string): { count: number; files: string[] } {
  if (!readyRoot || !fs.existsSync(readyRoot)) return { count: 0, files: [] };
  try {
    const files = fs
      .readdirSync(readyRoot)
      .filter((f) => /\.(mp4|mov|webm)$/i.test(f))
      .sort();
    return { count: files.length, files };
  } catch {
    return { count: 0, files: [] };
  }
}

export type IgPostMetric = {
  postId: string;
  timestamp: string;
  mediaProductType: string;
  permalink: string;
  views: number;
  reach: number;
  likes: number;
  comments: number;
  saved: number;
  shares: number;
  avgWatchMs: number;
  savesPer100: number;
  sharesPer100: number;
  caption: string;
  isBreakout12h: boolean;
  breakoutReason: string | null;
};

export type IgAnalyticsSummary = {
  available: boolean;
  latestSnapshotDate: string | null;
  followers: number | null;
  followerDelta7d: number | null;
  mediaCount: number | null;
  topReels: IgPostMetric[];
  breakouts: IgPostMetric[];
  recentPosts: IgPostMetric[];
};

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function readIgAnalytics(analyticsDir: string): IgAnalyticsSummary {
  const empty: IgAnalyticsSummary = {
    available: false,
    latestSnapshotDate: null,
    followers: null,
    followerDelta7d: null,
    mediaCount: null,
    topReels: [],
    breakouts: [],
    recentPosts: [],
  };
  if (!analyticsDir || !fs.existsSync(analyticsDir)) return empty;

  let latestSnapshotDate: string | null = null;
  let followers: number | null = null;
  let followerDelta7d: number | null = null;
  let mediaCount: number | null = null;

  const acctFile = path.join(analyticsDir, "account_history.csv");
  if (fs.existsSync(acctFile)) {
    const lines = fs.readFileSync(acctFile, "utf8").split(/\r?\n/).filter(Boolean);
    if (lines.length >= 2) {
      const headers = parseCsvLine(lines[0]);
      const idxDate = headers.indexOf("snapshot_date");
      const idxFol = headers.indexOf("followers");
      const idxMed = headers.indexOf("media_count");
      const rows = lines.slice(1).map(parseCsvLine);
      const latest = rows[rows.length - 1];
      if (latest) {
        latestSnapshotDate = latest[idxDate] || null;
        followers = Number.parseInt(latest[idxFol] || "", 10);
        if (!Number.isFinite(followers)) followers = null;
        mediaCount = Number.parseInt(latest[idxMed] || "", 10);
        if (!Number.isFinite(mediaCount)) mediaCount = null;
      }
      const prevIdx = Math.max(0, rows.length - 8);
      const prevFol = Number.parseInt(rows[prevIdx]?.[idxFol] || "", 10);
      if (followers !== null && Number.isFinite(prevFol)) {
        followerDelta7d = followers - prevFol;
      }
    }
  }

  const postsDir = path.join(analyticsDir, "posts");
  const posts: IgPostMetric[] = [];
  if (fs.existsSync(postsDir)) {
    const csvs = fs
      .readdirSync(postsDir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.csv$/i.test(f))
      .sort();
    const latestCsv = csvs[csvs.length - 1];
    if (latestCsv) {
      latestSnapshotDate = latestSnapshotDate || latestCsv.replace(/\.csv$/i, "");
      const lines = fs
        .readFileSync(path.join(postsDir, latestCsv), "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      if (lines.length >= 2) {
        const h = parseCsvLine(lines[0]);
        const col = (name: string) => h.indexOf(name);
        for (const rawLine of lines.slice(1)) {
          const r = parseCsvLine(rawLine);
          const views = Number.parseInt(r[col("views")] || "0", 10) || 0;
          const reach = Number.parseInt(r[col("reach")] || "0", 10) || 0;
          const likes = Number.parseInt(r[col("likes")] || "0", 10) || 0;
          const comments = Number.parseInt(r[col("comments")] || "0", 10) || 0;
          const saved = Number.parseInt(r[col("saved")] || "0", 10) || 0;
          const shares = Number.parseInt(r[col("shares")] || "0", 10) || 0;
          const avgWatchMs = Number.parseInt(r[col("avg_watch_ms")] || "0", 10) || 0;
          const mediaProductType = r[col("media_product_type")] || "";
          const savesPer100 = reach > 0 ? Number(((saved / reach) * 100).toFixed(2)) : 0;
          const sharesPer100 = reach > 0 ? Number(((shares / reach) * 100).toFixed(2)) : 0;

          // 3 Dec automated 12h breakout rule: >50K views OR avg_watch_ms >= 6000ms (clip length) with >20K views.
          const isReel = mediaProductType.toUpperCase().includes("REEL");
          let isBreakout12h = false;
          let breakoutReason: string | null = null;
          if (isReel && views >= 50_000) {
            isBreakout12h = true;
            breakoutReason = `${Math.round(views / 1000)}K views (>50K trigger)`;
          } else if (isReel && views >= 20_000 && avgWatchMs >= 6_000) {
            isBreakout12h = true;
            breakoutReason = `${(avgWatchMs / 1000).toFixed(1)}s avg watch on ${Math.round(views / 1000)}K views`;
          }

          posts.push({
            postId: r[col("post_id")] || "",
            timestamp: r[col("timestamp")] || "",
            mediaProductType,
            permalink: r[col("permalink")] || "",
            views,
            reach,
            likes,
            comments,
            saved,
            shares,
            avgWatchMs,
            savesPer100,
            sharesPer100,
            caption: r[col("caption")] || "",
            isBreakout12h,
            breakoutReason,
          });
        }
      }
    }
  }

  const reels = posts.filter((p) => p.mediaProductType.toUpperCase().includes("REEL"));
  const topReels = [...reels].sort((a, b) => b.views - a.views).slice(0, 12);
  const recentPosts = [...posts]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, 15);
  const breakouts = recentPosts.filter((p) => p.isBreakout12h).slice(0, 6);

  return {
    available: followers !== null || posts.length > 0,
    latestSnapshotDate,
    followers,
    followerDelta7d,
    mediaCount,
    topReels,
    breakouts,
    recentPosts,
  };
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
};

export function handlePublicMediaHttp(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ElanaStudioConfig,
): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const url = new URL(req.url || "/", "http://127.0.0.1");
  const rawPath = url.searchParams.get("path") || "";
  const ext = path.extname(rawPath).toLowerCase();
  const kind = IMAGE_EXTS.has(ext) ? "image" : VIDEO_EXTS.has(ext) ? "video" : null;
  if (!kind) {
    res.statusCode = 400;
    res.end("Unsupported media extension");
    return;
  }

  let resolved: string;
  try {
    resolved = assertPublicMediaPath(rawPath, kind, [cfg.publicQueueRoot, cfg.publicOutputRoot]);
  } catch (err) {
    res.statusCode = 403;
    res.end(err instanceof Error ? err.message : "Forbidden");
    return;
  }

  const stat = fs.statSync(resolved);
  const mime = MIME_BY_EXT[ext] || "application/octet-stream";
  res.setHeader("Content-Type", mime);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, max-age=120");

  const rangeHeader = req.headers.range;
  if (rangeHeader && kind === "video") {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(stat.size - 1, Number.parseInt(match[2], 10)) : stat.size - 1;
      if (start >= stat.size || start > end) {
        res.statusCode = 416;
        res.setHeader("Content-Range", `bytes */${stat.size}`);
        res.end();
        return;
      }
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
      res.setHeader("Content-Length", String(end - start + 1));
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(resolved, { start, end }).pipe(res);
      return;
    }
  }

  res.statusCode = 200;
  res.setHeader("Content-Length", String(stat.size));
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(resolved).pipe(res);
}
