import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";

export interface PrefabEntry {
  name: string;
  moduleId: string;
  sourceFile: string;
  tags: string[];
  metaMeshes: string[];
}

interface CacheEntry {
  mtimeMs: number;
  entries: PrefabEntry[];
}

const fileCache = new Map<string, CacheEntry>();

function parsePrefabXmlFast(content: string, moduleId: string, sourceFile: string): PrefabEntry[] {
  const results: PrefabEntry[] = [];
  // Extract top-level <game_entity name="..."> blocks safely via lightweight tag depth scanning
  const openTagRegex = /<game_entity\b([^>]*)>/g;
  const nameRegex = /\bname\s*=\s*"([^"]+)"/;
  const tagRegex = /<tag\b[^>]*\bname\s*=\s*"([^"]+)"/g;
  const meshRegex = /<meta_mesh_component\b[^>]*\bname\s*=\s*"([^"]+)"/g;

  // Track nesting depth of <game_entity> to capture only top-level prefab definitions cleanly
  const tokenRegex = /<\/?game_entity\b[^>]*>/g;
  let depth = 0;
  let currentStart = -1;
  let currentName = "";

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(content)) !== null) {
    const token = match[0];
    const isClosing = token.startsWith("</");
    const isSelfClosing = token.endsWith("/>");

    if (!isClosing) {
      if (depth === 0) {
        const nm = nameRegex.exec(token);
        currentName = nm ? nm[1] : "";
        currentStart = match.index;
        if (isSelfClosing && currentName) {
          results.push({ name: currentName, moduleId, sourceFile, tags: [], metaMeshes: [] });
          currentStart = -1;
          currentName = "";
          continue;
        }
      }
      if (!isSelfClosing) depth++;
    } else {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && currentStart >= 0 && currentName) {
        const block = content.slice(currentStart, match.index + token.length);
        const tags = new Set<string>();
        const meshes = new Set<string>();
        let m: RegExpExecArray | null;
        tagRegex.lastIndex = 0;
        while ((m = tagRegex.exec(block)) !== null) tags.add(m[1]);
        meshRegex.lastIndex = 0;
        while ((m = meshRegex.exec(block)) !== null) meshes.add(m[1]);

        results.push({
          name: currentName,
          moduleId,
          sourceFile,
          tags: [...tags],
          metaMeshes: [...meshes],
        });
        currentStart = -1;
        currentName = "";
      }
    }
  }

  // Fallback in case of single-line empty match edge case
  void openTagRegex;
  return results;
}

export function searchPrefabs(
  config: AppConfig,
  opts: {
    query?: string;
    moduleId?: string;
    tag?: string;
    meshContains?: string;
    limit?: number;
    offset?: number;
  }
) {
  if (!config.modulesDir || !fs.existsSync(config.modulesDir)) {
    throw new Error("BANNERLORD_DIR/Modules not found. Set BANNERLORD_DIR environment variable.");
  }

  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const queryLower = opts.query?.toLowerCase();
  const tagLower = opts.tag?.toLowerCase();
  const meshLower = opts.meshContains?.toLowerCase();

  const moduleDirs = opts.moduleId
    ? [opts.moduleId]
    : fs
        .readdirSync(config.modulesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);

  let totalMatched = 0;
  const matched: PrefabEntry[] = [];

  for (const modId of moduleDirs) {
    const prefabsDir = path.join(config.modulesDir, modId, "Prefabs");
    if (!fs.existsSync(prefabsDir)) continue;

    let xmlFiles: string[];
    try {
      xmlFiles = fs
        .readdirSync(prefabsDir)
        .filter((f) => f.toLowerCase().endsWith(".xml"))
        .map((f) => path.join(prefabsDir, f));
    } catch {
      continue;
    }

    for (const file of xmlFiles) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }

      let cached = fileCache.get(file);
      if (!cached || cached.mtimeMs !== stat.mtimeMs) {
        const content = fs.readFileSync(file, "utf8");
        cached = {
          mtimeMs: stat.mtimeMs,
          entries: parsePrefabXmlFast(content, modId, path.basename(file)),
        };
        fileCache.set(file, cached);
      }

      for (const entry of cached.entries) {
        if (queryLower && !entry.name.toLowerCase().includes(queryLower)) continue;
        if (tagLower && !entry.tags.some((t) => t.toLowerCase().includes(tagLower))) continue;
        if (meshLower && !entry.metaMeshes.some((m) => m.toLowerCase().includes(meshLower))) continue;

        totalMatched++;
        if (totalMatched <= offset) continue;
        if (matched.length < limit) {
          matched.push(entry);
        }
      }
    }
  }

  return {
    totalMatched,
    offset,
    limit,
    returned: matched.length,
    prefabs: matched,
  };
}
