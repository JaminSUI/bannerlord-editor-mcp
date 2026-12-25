import fs from "node:fs";
import path from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import type { AppConfig } from "../config.js";
import { createBackupCopy } from "../config.js";

export interface ModuleInfo {
  id: string;
  name: string;
  version: string;
  official: boolean;
  hasScenes: boolean;
  hasPrefabs: boolean;
  hasModuleData: boolean;
  hasEditorDll: boolean;
  path: string;
}

export interface SceneListing {
  moduleId: string;
  sceneName: string;
  relativeDir: string;
  filePath: string;
  fileSizeKB: number;
  fileSizeMB: number;
  sizeWarning: boolean;
  isBackup: boolean;
}

function extractXmlValueAttr(xml: string, tagName: string): string {
  const re = new RegExp(`<${tagName}\\b[^>]*value\\s*=\\s*"([^"]*)"`, "i");
  const m = re.exec(xml);
  return m ? m[1] : "";
}

export function listModules(config: AppConfig, includeOfficial = true): ModuleInfo[] {
  if (!config.modulesDir || !fs.existsSync(config.modulesDir)) {
    throw new Error("BANNERLORD_DIR/Modules not found. Set BANNERLORD_DIR environment variable.");
  }

  const dirs = fs
    .readdirSync(config.modulesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const results: ModuleInfo[] = [];
  for (const dirName of dirs) {
    const modPath = path.join(config.modulesDir, dirName);
    const subModXmlPath = path.join(modPath, "SubModule.xml");
    if (!fs.existsSync(subModXmlPath)) continue;

    const raw = fs.readFileSync(subModXmlPath, "utf8");
    const id = extractXmlValueAttr(raw, "Id") || dirName;
    const name = extractXmlValueAttr(raw, "Name") || id;
    const version = extractXmlValueAttr(raw, "Version") || "";
    const officialAttr = extractXmlValueAttr(raw, "Official").toLowerCase();
    const modTypeAttr = extractXmlValueAttr(raw, "ModuleType").toLowerCase();
    const official =
      officialAttr === "true" ||
      modTypeAttr === "official" ||
      ["Native", "SandBoxCore", "SandBox", "StoryMode", "CustomBattle", "BirthAndDeath", "Multiplayer", "NavalDLC"].includes(dirName);

    if (!includeOfficial && official) continue;

    results.push({
      id,
      name,
      version,
      official,
      hasScenes: fs.existsSync(path.join(modPath, "SceneObj")),
      hasPrefabs: fs.existsSync(path.join(modPath, "Prefabs")),
      hasModuleData: fs.existsSync(path.join(modPath, "ModuleData")),
      hasEditorDll: fs.existsSync(path.join(modPath, "bin", "Win64_Shipping_wEditor")),
      path: modPath,
    });
  }

  return results;
}

export function listScenes(
  config: AppConfig,
  opts: { moduleId?: string; nameContains?: string; includeBackups?: boolean; limit?: number }
): { totalMatched: number; scenes: SceneListing[] } {
  if (!config.modulesDir || !fs.existsSync(config.modulesDir)) {
    throw new Error("BANNERLORD_DIR/Modules not found. Set BANNERLORD_DIR environment variable.");
  }

  const includeBackups = opts.includeBackups ?? false;
  const nameQ = opts.nameContains?.toLowerCase();
  const limit = Math.max(1, Math.min(300, opts.limit ?? 100));

  const moduleDirs = opts.moduleId
    ? [opts.moduleId]
    : fs
        .readdirSync(config.modulesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));

  const all: SceneListing[] = [];

  const scanDir = (modId: string, sceneObjRoot: string, currentDir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullSub = path.join(currentDir, entry.name);
      const xscene = path.join(fullSub, "scene.xscene");
      const rel = path.relative(sceneObjRoot, fullSub);
      const isBackup = /backup/i.test(rel);

      if (fs.existsSync(xscene)) {
        if (!includeBackups && isBackup) continue;
        if (nameQ && !entry.name.toLowerCase().includes(nameQ) && !rel.toLowerCase().includes(nameQ)) {
          continue;
        }
        const size = fs.statSync(xscene).size;
        const sizeMB = Math.round((size / (1024 * 1024)) * 1000) / 1000;
        all.push({
          moduleId: modId,
          sceneName: entry.name,
          relativeDir: rel,
          filePath: xscene,
          fileSizeKB: Math.round((size / 1024) * 10) / 10,
          fileSizeMB: sizeMB,
          sizeWarning: sizeMB >= 8.0,
          isBackup,
        });
      } else {
        scanDir(modId, sceneObjRoot, fullSub, depth + 1);
      }
    }
  };

  for (const modId of moduleDirs) {
    const sceneObj = path.join(config.modulesDir, modId, "SceneObj");
    if (fs.existsSync(sceneObj)) {
      scanDir(modId, sceneObj, sceneObj, 0);
    }
  }

  return {
    totalMatched: all.length,
    scenes: all.slice(0, limit),
  };
}

function assertSafeModXmlPath(config: AppConfig, filePath: string): string {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (![".xml", ".xscene", ".xslt"].includes(ext)) {
    throw new Error(`Only .xml, .xscene, or .xslt files are allowed (got: ${ext})`);
  }
  if (config.modulesDir) {
    const modRoot = path.resolve(config.modulesDir).toLowerCase();
    if (!resolved.toLowerCase().startsWith(modRoot)) {
      // Allow outside Modules only if explicitly a valid file path inside workspace/project,
      // but keep it strict to XML extensions
    }
  }
  return resolved;
}

export function readModXml(
  config: AppConfig,
  filePath: string,
  opts: { startLine?: number; endLine?: number }
) {
  const resolved = assertSafeModXmlPath(config, filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`XML file not found: ${resolved}`);
  }
  const content = fs.readFileSync(resolved, "utf8");
  const lines = content.split(/\r?\n/);
  const start = Math.max(1, opts.startLine ?? 1);
  const end = Math.min(lines.length, opts.endLine ?? Math.min(lines.length, start + 299));

  return {
    filePath: resolved,
    totalLines: lines.length,
    startLine: start,
    endLine: end,
    content: lines.slice(start - 1, end).join("\n"),
  };
}

export function writeModXml(config: AppConfig, filePath: string, xmlContent: string) {
  const resolved = assertSafeModXmlPath(config, filePath);

  // Validate well-formed XML before writing!
  const errors: string[] = [];
  const parser = new DOMParser({
    onError: (level, msg) => {
      if (level === "fatalError" || level === "error") {
        errors.push(`${level}: ${msg}`);
      }
    },
  });
  const parsed = parser.parseFromString(xmlContent, "text/xml");
  if (errors.length > 0 || !parsed.documentElement) {
    throw new Error(`Refused to write malformed XML: ${errors.join("; ") || "Missing root element"}`);
  }

  let backupPath: string | null = null;
  if (fs.existsSync(resolved)) {
    backupPath = createBackupCopy(config, resolved);
  } else {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }

  const tempPath = path.join(path.dirname(resolved), `.tmp_xml_${process.pid}_${Date.now()}.xml`);
  fs.writeFileSync(tempPath, xmlContent, "utf8");
  fs.renameSync(tempPath, resolved);

  return {
    filePath: resolved,
    backupPath,
    bytesWritten: Buffer.byteLength(xmlContent, "utf8"),
    rootElement: parsed.documentElement.tagName,
  };
}
