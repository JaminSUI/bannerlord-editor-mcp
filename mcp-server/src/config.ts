import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type EditorMcpMode = "offline" | "lean" | "full";

export interface AppConfig {
  bannerlordDir: string | null;
  modulesDir: string | null;
  bridgeUrl: string;
  bridgeTimeoutMs: number;
  backupDir: string;
  toolMode: EditorMcpMode;
}

const OFFLINE_EXACT_TOOLS: ReadonlySet<string> = new Set([
  "search_prefabs",
  "list_modules",
  "list_scenes",
  "editor_get_errors",
]);

const LEAN_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "mod_read_xml",
  "mod_write_xml",
  "live_query_prefabs",
  "live_console_command",
  "live_edit_entity_tags",
  "live_manage_entity_script",
  "live_set_environment",
  "live_navmesh_set_walkable",
]);

export function parseEditorMcpMode(raw?: string): EditorMcpMode {
  const val = (raw || "lean").trim().toLowerCase();
  if (val === "offline" || val === "lean" || val === "full") {
    return val;
  }
  return "lean";
}

export function shouldRegisterTool(mode: EditorMcpMode, toolName: string): boolean {
  if (mode === "full") {
    return true;
  }
  if (mode === "offline") {
    return (
      toolName.startsWith("xscene_") ||
      toolName.startsWith("navmesh_") ||
      OFFLINE_EXACT_TOOLS.has(toolName)
    );
  }
  // mode === "lean"
  return !LEAN_EXCLUDED_TOOLS.has(toolName);
}

function detectBannerlordDir(): string | null {
  const envDir =
    process.env.BANNERLORD_DIR ||
    process.env.BANNERLORD_GAME_DIR ||
    process.env.BannerlordRoot;
  if (envDir && fs.existsSync(envDir)) {
    return path.resolve(envDir);
  }

  const candidates: string[] = [];
  const drives = ["C", "D", "E", "F", "G", "H", "I", "J"];
  for (const d of drives) {
    candidates.push(
      `${d}:\\SteamLibrary\\steamapps\\common\\Mount & Blade II Bannerlord`,
      `${d}:\\Program Files (x86)\\Steam\\steamapps\\common\\Mount & Blade II Bannerlord`,
      `${d}:\\Steam\\steamapps\\common\\Mount & Blade II Bannerlord`,
      `${d}:\\Games\\Mount & Blade II Bannerlord`
    );
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, "Modules", "Native", "SubModule.xml"))) {
        return candidate;
      }
    } catch {
      // ignore inaccessible drives
    }
  }
  return null;
}

export function loadConfig(): AppConfig {
  const bannerlordDir = detectBannerlordDir();
  const modulesDir = bannerlordDir ? path.join(bannerlordDir, "Modules") : null;

  const port = process.env.BANNERLORD_BRIDGE_PORT || "18480";
  const bridgeUrl = (process.env.BANNERLORD_BRIDGE_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const bridgeTimeoutMs = Math.max(1000, Number(process.env.BANNERLORD_BRIDGE_TIMEOUT_MS || "12000"));

  const localAppData = process.env.LOCALAPPDATA || os.tmpdir();
  const backupDir =
    process.env.BANNERLORD_MCP_BACKUP_DIR ||
    path.join(localAppData, "bannerlord-editor-mcp", "backups");
  const toolMode = parseEditorMcpMode(process.env.EDITOR_MCP_MODE);

  return {
    bannerlordDir,
    modulesDir,
    bridgeUrl,
    bridgeTimeoutMs,
    backupDir,
    toolMode,
  };
}

export function resolveSceneFilePath(
  config: AppConfig,
  opts: { scenePath?: string; moduleId?: string; sceneName?: string }
): string {
  if (opts.scenePath) {
    const resolved = path.resolve(opts.scenePath);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return path.join(resolved, "scene.xscene");
    }
    if (path.basename(resolved).toLowerCase() === "navmesh.bin") {
      return path.join(path.dirname(resolved), "scene.xscene");
    }
    return resolved;
  }

  if (opts.moduleId && opts.sceneName) {
    if (!config.modulesDir) {
      throw new Error("BANNERLORD_DIR is not configured or auto-detected. Provide an absolute scenePath or set BANNERLORD_DIR.");
    }
    return path.join(config.modulesDir, opts.moduleId, "SceneObj", opts.sceneName, "scene.xscene");
  }

  throw new Error("Provide either 'scenePath' (absolute path to scene.xscene) or both 'moduleId' and 'sceneName'.");
}

export function createBackupCopy(config: AppConfig, targetFilePath: string): string {
  fs.mkdirSync(config.backupDir, { recursive: true });
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .replace("Z", "");
  const safeBase = path
    .basename(path.dirname(targetFilePath))
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  const fileName = path.basename(targetFilePath).replace(/[^a-zA-Z0-9._-]/g, "_");
  const backupPath = path.join(config.backupDir, `${stamp}_${safeBase}_${fileName}`);
  fs.copyFileSync(targetFilePath, backupPath);
  return backupPath;
}
