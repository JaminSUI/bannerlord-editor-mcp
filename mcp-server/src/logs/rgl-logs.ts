import fs from "node:fs";
import path from "node:path";

export interface ParsedLogLine {
  lineNumber: number;
  severity: "error" | "warning" | "info";
  text: string;
}

const NOISE_PATTERNS = [
  /libpng warning:\s*iCCP/i,
  /QLayout:\s*Attempting to add QLayout/i,
  /QMetaObject::connectSlotsByName/i,
];

const ERROR_PATTERN =
  /(\berror\b|exception|assert|crash|fatal|corrupt|invalid|failed to|could not find|missing|not found|unable to)/i;
const WARNING_PATTERN = /(\bwarning\b|rgl_post_warning_line|\bwarn\b)/i;

export function getBannerlordLogsDir(): string {
  const programData = process.env.ProgramData || "C:\\ProgramData";
  return path.join(programData, "Mount and Blade II Bannerlord", "logs");
}

export function resolveLogFiles(processId?: number): {
  logsDir: string;
  rglLogPath: string | null;
  rglErrorsPath: string | null;
  watchdogPath: string | null;
} {
  const logsDir = getBannerlordLogsDir();
  if (!fs.existsSync(logsDir)) {
    return { logsDir, rglLogPath: null, rglErrorsPath: null, watchdogPath: null };
  }

  if (processId) {
    const pLog = path.join(logsDir, `rgl_log_${processId}.txt`);
    const pErr = path.join(logsDir, `rgl_log_errors_${processId}.txt`);
    const pWatch = path.join(logsDir, `watchdog_log_${processId}.txt`);
    return {
      logsDir,
      rglLogPath: fs.existsSync(pLog) ? pLog : null,
      rglErrorsPath: fs.existsSync(pErr) ? pErr : null,
      watchdogPath: fs.existsSync(pWatch) ? pWatch : null,
    };
  }

  const files = fs
    .readdirSync(logsDir)
    .map((name) => {
      const full = path.join(logsDir, name);
      try {
        return { name, full, mtimeMs: fs.statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { name: string; full: string; mtimeMs: number } => x !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const latestMain = files.find((f) => /^rgl_log_\d+\.txt$/i.test(f.name))?.full ?? null;
  const latestErr = files.find((f) => /^rgl_log_errors_\d+\.txt$/i.test(f.name))?.full ?? null;
  const latestWatch = files.find((f) => /^watchdog_log_\d+\.txt$/i.test(f.name))?.full ?? null;

  return {
    logsDir,
    rglLogPath: latestMain,
    rglErrorsPath: latestErr,
    watchdogPath: latestWatch,
  };
}

export function getFileByteSize(filePath: string | null): number {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function readRglLogEntries(
  filePath: string | null,
  opts: {
    severity?: "all" | "error" | "warning";
    keyword?: string;
    excludeNoise?: boolean;
    afterByteOffset?: number;
    limit?: number;
  } = {}
): {
  filePath: string | null;
  fileSizeBytes: number;
  entries: ParsedLogLine[];
} {
  if (!filePath || !fs.existsSync(filePath)) {
    return { filePath, fileSizeBytes: 0, entries: [] };
  }

  const stat = fs.statSync(filePath);
  const startByte = Math.max(0, Math.min(stat.size, opts.afterByteOffset ?? 0));
  const readBytes = Math.min(stat.size - startByte, 2 * 1024 * 1024); // read up to last 2MB
  const actualStart = stat.size - readBytes > startByte ? stat.size - readBytes : startByte;

  const fd = fs.openSync(filePath, "r");
  let content = "";
  try {
    const buf = Buffer.alloc(stat.size - actualStart);
    fs.readSync(fd, buf, 0, buf.length, actualStart);
    content = buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }

  const excludeNoise = opts.excludeNoise ?? true;
  const severityFilter = opts.severity ?? "all";
  const keywordLower = opts.keyword?.toLowerCase();
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));

  const rawLines = content.split(/\r?\n/);
  const matched: ParsedLogLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    if (excludeNoise && NOISE_PATTERNS.some((re) => re.test(line))) continue;

    let sev: "error" | "warning" | "info" = "info";
    if (ERROR_PATTERN.test(line)) sev = "error";
    else if (WARNING_PATTERN.test(line)) sev = "warning";
    else continue; // only return warnings & errors (unless keyword explicitly matches)

    if (severityFilter !== "all" && sev !== severityFilter) continue;
    if (keywordLower && !line.toLowerCase().includes(keywordLower)) continue;

    matched.push({
      lineNumber: i + 1,
      severity: sev,
      text: line.length > 500 ? line.slice(0, 500) + "..." : line,
    });
  }

  return {
    filePath,
    fileSizeBytes: stat.size,
    entries: matched.length > limit ? matched.slice(matched.length - limit) : matched,
  };
}
