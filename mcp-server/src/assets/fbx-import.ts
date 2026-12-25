import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";
import type { BridgeClient } from "../bridge-client.js";
import { getFileByteSize, readRglLogEntries, resolveLogFiles } from "../logs/rgl-logs.js";

export interface FbxInspection {
  filePath: string;
  fileSizeBytes: number;
  isBinaryFbx: boolean;
  stem: string;
  detectedMeshNames: string[];
}

export function inspectFbxFile(fbxPath: string): FbxInspection {
  const resolved = path.resolve(fbxPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`FBX file not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  const headSize = Math.min(stat.size, 2 * 1024 * 1024);
  const fd = fs.openSync(resolved, "r");
  const buf = Buffer.alloc(headSize);
  try {
    fs.readSync(fd, buf, 0, headSize, 0);
  } finally {
    fs.closeSync(fd);
  }

  const isBinaryFbx = buf.subarray(0, 20).toString("ascii").startsWith("Kaydara FBX Binary");
  const stem = path.basename(resolved, path.extname(resolved));
  const meshNames = new Set<string>();

  const text = buf.toString("latin1");
  if (isBinaryFbx) {
    // Binary FBX encodes object names as "<Name>\x00\x01Model" or "<Name>\x00\x01Geometry"
    const re = /([A-Za-z0-9_.\-]{2,80})\x00\x01(?:Model|Mesh)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const name = m[1].trim();
      if (name && !name.startsWith("Model::") && !/^(RootNode|Camera|Lamp|Light)$/i.test(name)) {
        meshNames.add(name);
      }
      if (meshNames.size >= 30) break;
    }
  } else {
    const re = /Model:\s*\d+,\s*"Model::([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      meshNames.add(m[1].trim());
      if (meshNames.size >= 30) break;
    }
  }

  if (meshNames.size === 0) {
    meshNames.add(stem);
  }

  return {
    filePath: resolved,
    fileSizeBytes: stat.size,
    isBinaryFbx,
    stem,
    detectedMeshNames: [...meshNames],
  };
}

function findMatchingTpacs(assetsDir: string, stem: string): Array<{ filePath: string; mtimeMs: number; size: number }> {
  if (!fs.existsSync(assetsDir)) return [];
  const lowerStem = stem.toLowerCase();
  const found: Array<{ filePath: string; mtimeMs: number; size: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name.toLowerCase().endsWith(".tpac") && entry.name.toLowerCase().includes(lowerStem)) {
        const st = fs.statSync(full);
        found.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  };
  walk(assetsDir, 0);
  return found;
}

export async function importOrReimportFbx(
  config: AppConfig,
  bridge: BridgeClient,
  opts: {
    fbxPath: string;
    moduleId: string;
    subFolder?: string;
    expectedMeshNames?: string[];
    waitMs?: number;
  }
) {
  if (!config.modulesDir) {
    throw new Error("BANNERLORD_DIR is not configured. Set BANNERLORD_DIR first.");
  }

  const moduleDir = path.join(config.modulesDir, opts.moduleId);
  if (!fs.existsSync(moduleDir)) {
    throw new Error(`Target module directory does not exist: ${moduleDir}`);
  }

  const fbxInfo = inspectFbxFile(opts.fbxPath);
  const assetSourcesDir = path.join(moduleDir, "AssetSources", opts.subFolder || "");
  const assetsDir = path.join(moduleDir, "Assets");
  fs.mkdirSync(assetSourcesDir, { recursive: true });

  const destFbxPath = path.join(assetSourcesDir, path.basename(fbxInfo.filePath));
  const alreadyExistedInModule = fs.existsSync(destFbxPath);

  // Stage / overwrite FBX inside Module's AssetSources
  if (path.resolve(fbxInfo.filePath).toLowerCase() !== path.resolve(destFbxPath).toLowerCase()) {
    fs.copyFileSync(fbxInfo.filePath, destFbxPath);
  } else {
    // Touch mtime so Bannerlord's CheckResourceModifications detects modification even if edited in-place
    const now = new Date();
    fs.utimesSync(destFbxPath, now, now);
  }

  const tpacsBefore = findMatchingTpacs(assetsDir, fbxInfo.stem);
  const maxMtimeBefore = tpacsBefore.reduce((m, t) => Math.max(m, t.mtimeMs), 0);
  const expectedMeshes =
    opts.expectedMeshNames && opts.expectedMeshNames.length > 0
      ? opts.expectedMeshNames
      : fbxInfo.detectedMeshNames;

  // Check if live editor bridge is online
  const health = await bridge.checkHealth();
  if (!health.connected) {
    return {
      success: false,
      status: "staged_editor_offline",
      stagedFbxPath: destFbxPath,
      wasReimport: alreadyExistedInModule || tpacsBefore.length > 0,
      existingTpacs: tpacsBefore.map((t) => t.filePath),
      detectedMeshNames: fbxInfo.detectedMeshNames,
      message:
        "FBX 文件已复制/更新到模块的 AssetSources 目录，但 Bannerlord Modding Kit 实时桥接当前未连接。请启动 Modding Kit（勾选 BannerlordEditorBridge）后重试即可自动触发重导并校验。",
    };
  }

  const pid = (health.health as unknown as { processId?: number })?.processId;
  const logFiles = resolveLogFiles(pid);
  const logOffsetBefore = getFileByteSize(logFiles.rglLogPath);

  // Trigger CheckResourceModifications inside running Modding Kit
  const reimportRes = await bridge.post<{
    triggeredCheckResourceModifications: boolean;
    triggerError?: string;
    meshChecks: Array<{ name: string; loadedAsMetaMesh: boolean; loadedAsMesh: boolean; loaded: boolean }>;
    newManagedLogs: Array<{ severity: string; message: string }>;
    processId: number;
  }>("/assets/reimport", {
    expectedMeshes,
    checkSceneResources: true,
  });

  // Wait briefly for .tpac output flush if Bannerlord re-imported asynchronously
  const waitMs = Math.max(500, Math.min(10000, opts.waitMs ?? 2000));
  await new Promise((r) => setTimeout(r, waitMs));

  const tpacsAfter = findMatchingTpacs(assetsDir, fbxInfo.stem);
  const maxMtimeAfter = tpacsAfter.reduce((m, t) => Math.max(m, t.mtimeMs), 0);
  const tpacUpdated = maxMtimeAfter > maxMtimeBefore || tpacsAfter.length > tpacsBefore.length;

  // Re-check loaded meshes after wait
  const verifyRes = await bridge.post<{
    meshChecks: Array<{ name: string; loadedAsMetaMesh: boolean; loadedAsMesh: boolean; loaded: boolean }>;
  }>("/assets/reimport", {
    expectedMeshes,
    checkSceneResources: false,
  });

  const anyMeshLoaded = verifyRes.meshChecks.length > 0 && verifyRes.meshChecks.every((m) => m.loaded);
  const newRglLogs = readRglLogEntries(logFiles.rglLogPath, {
    afterByteOffset: logOffsetBefore,
    excludeNoise: true,
    severity: "all",
    limit: 50,
  });

  const hasImportErrors =
    Boolean(reimportRes.triggerError) ||
    newRglLogs.entries.some((e) => e.severity === "error") ||
    reimportRes.newManagedLogs.some((e) => e.severity === "error");

  let status: string;
  let success: boolean;
  let message: string;

  if (tpacUpdated && !hasImportErrors) {
    status = "success_reimported";
    success = true;
    message = `导入/重导成功！已更新 ${tpacsAfter.length} 个 .tpac 资产包，引擎资源检查通过。`;
  } else if (anyMeshLoaded && !hasImportErrors) {
    status = "success_loaded";
    success = true;
    message = `模型已在引擎中加载可用（已触发 CheckResourceModifications；若 .tpac 未变化说明 FBX 内容未变更或需确认 Mesh 名称）。`;
  } else if (!tpacUpdated && tpacsBefore.length === 0) {
    status = "staged_needs_first_import_in_resource_browser";
    success = false;
    message =
      `FBX 已放入 ${destFbxPath}，并触发了 CheckResourceModifications。由于这是一个全新 FBX（尚无对应的 .tpac 资产包），Bannerlord 官方引擎限制首次导入必须在 Modding Kit 的 Resource Browser 中右键 "Import New Asset" 完成一次初始导入设置；首次导入生成 .tpac 后，后续所有修改均可直接通过本工具一键重导。`;
  } else {
    status = hasImportErrors ? "failed_with_errors" : "reimport_unconfirmed";
    success = false;
    message = hasImportErrors
      ? "触发重导过程中检测到引擎报错，请查看下方 newRglErrors / newManagedLogs。"
      : "已更新 AssetSources 并触发 CheckResourceModifications，但未检测到目标 .tpac 更新或目标 Mesh 加载，请检查 FBX 命名与材质配置。";
  }

  return {
    success,
    status,
    message,
    stagedFbxPath: destFbxPath,
    tpacUpdated,
    tpacs: tpacsAfter.map((t) => ({ filePath: t.filePath, sizeBytes: t.size })),
    meshChecks: verifyRes.meshChecks,
    newManagedLogs: reimportRes.newManagedLogs,
    newRglErrors: newRglLogs.entries,
  };
}
