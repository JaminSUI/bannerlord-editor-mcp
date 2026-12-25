import fs from "node:fs";
import path from "node:path";
import { DOMParser, XMLSerializer, type Document, type Element } from "@xmldom/xmldom";
import type { AppConfig } from "../config.js";
import { createBackupCopy } from "../config.js";

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface XSceneScript {
  name: string;
  variables: Record<string, string>;
}

export interface XSceneEntitySummary {
  entityPath: string;
  name: string;
  prefab: string;
  oldPrefabName: string;
  mobility: string;
  position: Vec3;
  rotationEuler: Vec3;
  rotationDegrees: Vec3;
  scale: Vec3;
  tags: string[];
  metaMeshes: string[];
  scripts: string[];
  childCount: number;
  children?: XSceneEntitySummary[];
}

export interface XSceneEntityDetail extends XSceneEntitySummary {
  scriptDetails: XSceneScript[];
  visibilityMasks: Record<string, string>;
  attributes: Record<string, string>;
}

export interface XSceneInfo {
  filePath: string;
  fileSizeBytes: number;
  fileSizeMB: number;
  sizeWarning: string | null;
  sceneName: string;
  version: string;
  uniqueToken: string;
  revision: string;
  floraBoundingRect: { min: string; max: string } | null;
  levels: Array<{ name: string; mask: string }>;
  environmentSummary: Record<string, string>;
  hasTerrain: boolean;
  rootEntityCount: number;
  totalEntityCount: number;
  topPrefabs: Array<{ name: string; count: number }>;
  topTags: Array<{ name: string; count: number }>;
}

export interface CreateEntitySpec {
  parentPath?: string;
  name?: string;
  prefab?: string;
  oldPrefabName?: string;
  mobility?: string;
  position?: Partial<Vec3>;
  rotationEuler?: Partial<Vec3>;
  rotationDegrees?: Partial<Vec3>;
  scale?: Partial<Vec3> | number;
  tags?: string[];
  metaMeshes?: string[];
  scripts?: Array<{ name: string; variables?: Record<string, string | number | boolean> }>;
}

export interface UpdateEntitySpec {
  entityPath?: string;
  matchName?: string;
  newName?: string;
  prefab?: string;
  oldPrefabName?: string;
  mobility?: string;
  position?: Partial<Vec3>;
  deltaPosition?: Partial<Vec3>;
  rotationEuler?: Partial<Vec3>;
  rotationDegrees?: Partial<Vec3>;
  scale?: Partial<Vec3> | number;
  tags?: {
    set?: string[];
    add?: string[];
    remove?: string[];
  };
  metaMeshes?: {
    set?: string[];
    add?: string[];
    remove?: string[];
  };
  scripts?: {
    add?: Array<{ name: string; variables?: Record<string, string | number | boolean> }>;
    remove?: string[];
    setVariables?: Array<{ scriptName: string; fieldName: string; value: string | number | boolean }>;
    removeVariables?: Array<{ scriptName: string; fieldName: string }>;
  };
}

function round5(n: number): number {
  return Math.round(n * 100000) / 100000;
}

function parseVec3Attr(raw: string | null | undefined, fallback: Vec3): Vec3 {
  if (!raw) return { ...fallback };
  const parts = raw.split(",").map((p) => Number.parseFloat(p.trim()));
  return {
    x: Number.isFinite(parts[0]) ? parts[0] : fallback.x,
    y: Number.isFinite(parts[1]) ? parts[1] : fallback.y,
    z: Number.isFinite(parts[2]) ? parts[2] : fallback.z,
  };
}

function formatVec3Attr(v: Vec3): string {
  return `${v.x.toFixed(5)}, ${v.y.toFixed(5)}, ${v.z.toFixed(5)}`;
}

function directChildElements(parent: Element, tagName?: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes.item(i);
    if (node && node.nodeType === 1) {
      const el = node as Element;
      if (!tagName || el.tagName === tagName) {
        out.push(el);
      }
    }
  }
  return out;
}

function firstDirectChild(parent: Element, tagName: string): Element | null {
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes.item(i);
    if (node && node.nodeType === 1) {
      const el = node as Element;
      if (el.tagName === tagName) return el;
    }
  }
  return null;
}

function getOrCreateChild(doc: Document, parent: Element, tagName: string, indent: string): Element {
  const existing = firstDirectChild(parent, tagName);
  if (existing) return existing;
  const created = doc.createElement(tagName);
  appendElementIndented(doc, parent, created, indent);
  return created;
}

function appendElementIndented(doc: Document, parent: Element, child: Element, indent: string): void {
  const parentIndent = indent.length >= 2 ? indent.slice(0, -2) : "";
  const last = parent.lastChild;
  if (last && last.nodeType === 3 && /^\s*$/.test(last.nodeValue || "")) {
    parent.insertBefore(doc.createTextNode(`\n${indent}`), last);
    parent.insertBefore(child, last);
  } else {
    parent.appendChild(doc.createTextNode(`\n${indent}`));
    parent.appendChild(child);
    parent.appendChild(doc.createTextNode(`\n${parentIndent}`));
  }
}

function removeElementClean(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  const prev = el.previousSibling;
  if (prev && prev.nodeType === 3 && /^\s*$/.test(prev.nodeValue || "")) {
    parent.removeChild(prev);
  }
  parent.removeChild(el);
}

function getEntityChildren(entityEl: Element): Element[] {
  const childrenEl = firstDirectChild(entityEl, "children");
  if (!childrenEl) return [];
  return directChildElements(childrenEl, "game_entity");
}

function getEntitiesRoot(doc: Document): Element {
  const sceneEl = doc.documentElement;
  if (!sceneEl || sceneEl.tagName !== "scene") {
    throw new Error("Invalid .xscene file: missing root <scene> element.");
  }
  let entitiesEl = firstDirectChild(sceneEl, "entities");
  if (!entitiesEl) {
    entitiesEl = doc.createElement("entities");
    appendElementIndented(doc, sceneEl, entitiesEl, "  ");
  }
  return entitiesEl;
}

export function loadXSceneDocument(filePath: string): { doc: Document; rawSize: number } {
  if (!fs.existsSync(filePath)) {
    throw new Error(`scene.xscene file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const stat = fs.statSync(filePath);
  const errors: string[] = [];
  const parser = new DOMParser({
    onError: (level, msg) => {
      if (level === "fatalError" || level === "error") {
        errors.push(`${level}: ${msg}`);
      }
    },
  });
  const doc = parser.parseFromString(raw, "text/xml");
  if (errors.length > 0 && !doc.documentElement) {
    throw new Error(`Failed to parse XML (${filePath}): ${errors.join("; ")}`);
  }
  return { doc, rawSize: stat.size };
}

export function saveXSceneDocument(
  config: AppConfig,
  filePath: string,
  doc: Document
): { backupPath: string; fileSizeBytes: number; fileSizeMB: number; sizeWarning: string | null } {
  const backupPath = createBackupCopy(config, filePath);
  const serializer = new XMLSerializer();
  const serialized = serializer.serializeToString(doc);

  // Atomic write via temp file in same directory, then rename
  const tempPath = path.join(
    path.dirname(filePath),
    `.tmp_xscene_${process.pid}_${Date.now()}.xscene`
  );
  fs.writeFileSync(tempPath, serialized, "utf8");
  fs.renameSync(tempPath, filePath);

  const fileSizeBytes = fs.statSync(filePath).size;
  const fileSizeMB = Math.round((fileSizeBytes / (1024 * 1024)) * 1000) / 1000;
  const sizeWarning =
    fileSizeMB >= 8.0
      ? `警告: scene.xscene 体积已达 ${fileSizeMB} MB，接近骑砍2约 9-11 MB 的稳定性上限，建议将重复物体打包为 Prefab。`
      : null;

  return { backupPath, fileSizeBytes, fileSizeMB, sizeWarning };
}

function readEntitySummary(el: Element, entityPath: string, treeDepth: number): XSceneEntitySummary {
  const transformEl = firstDirectChild(el, "transform");
  const position = parseVec3Attr(transformEl?.getAttribute("position"), { x: 0, y: 0, z: 0 });
  const rotationEuler = parseVec3Attr(transformEl?.getAttribute("rotation_euler"), { x: 0, y: 0, z: 0 });
  const rotationDegrees: Vec3 = {
    x: round5(rotationEuler.x * RAD_TO_DEG),
    y: round5(rotationEuler.y * RAD_TO_DEG),
    z: round5(rotationEuler.z * RAD_TO_DEG),
  };
  const scale = parseVec3Attr(transformEl?.getAttribute("scale"), { x: 1, y: 1, z: 1 });

  const tagsEl = firstDirectChild(el, "tags");
  const tags = tagsEl
    ? directChildElements(tagsEl, "tag")
        .map((t) => t.getAttribute("name") || "")
        .filter(Boolean)
    : [];

  const compsEl = firstDirectChild(el, "components");
  const metaMeshes = compsEl
    ? directChildElements(compsEl, "meta_mesh_component")
        .map((m) => m.getAttribute("name") || "")
        .filter(Boolean)
    : [];

  const scriptsEl = firstDirectChild(el, "scripts");
  const scripts = scriptsEl
    ? directChildElements(scriptsEl, "script")
        .map((s) => s.getAttribute("name") || "")
        .filter(Boolean)
    : [];

  const childEls = getEntityChildren(el);
  const summary: XSceneEntitySummary = {
    entityPath,
    name: el.getAttribute("name") || "",
    prefab: el.getAttribute("prefab") || "",
    oldPrefabName: el.getAttribute("old_prefab_name") || "",
    mobility: el.getAttribute("mobility") || "",
    position,
    rotationEuler,
    rotationDegrees,
    scale,
    tags,
    metaMeshes,
    scripts,
    childCount: childEls.length,
  };

  if (treeDepth > 0 && childEls.length > 0) {
    summary.children = childEls.map((child, idx) =>
      readEntitySummary(child, `${entityPath}/${idx}`, treeDepth - 1)
    );
  }

  return summary;
}

function readEntityDetail(el: Element, entityPath: string, childDepth: number): XSceneEntityDetail {
  const base = readEntitySummary(el, entityPath, childDepth);

  const scriptsEl = firstDirectChild(el, "scripts");
  const scriptDetails: XSceneScript[] = [];
  if (scriptsEl) {
    for (const sEl of directChildElements(scriptsEl, "script")) {
      const sName = sEl.getAttribute("name") || "";
      const varsEl = firstDirectChild(sEl, "variables");
      const variables: Record<string, string> = {};
      if (varsEl) {
        for (const vEl of directChildElements(varsEl, "variable")) {
          const vn = vEl.getAttribute("name");
          if (vn) variables[vn] = vEl.getAttribute("value") ?? "";
        }
      }
      scriptDetails.push({ name: sName, variables });
    }
  }

  const visEl = firstDirectChild(el, "visibility_masks");
  const visibilityMasks: Record<string, string> = {};
  if (visEl) {
    for (const vm of directChildElements(visEl, "visibility_mask")) {
      const vn = vm.getAttribute("name");
      if (vn) visibilityMasks[vn] = vm.getAttribute("value") ?? "";
    }
  }

  const attributes: Record<string, string> = {};
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes.item(i);
    if (attr) attributes[attr.name] = attr.value;
  }

  return {
    ...base,
    scriptDetails,
    visibilityMasks,
    attributes,
  };
}

function resolveEntityByPath(doc: Document, entityPath: string): Element | null {
  const segments = entityPath
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => Number.parseInt(s, 10));

  if (segments.length === 0 || segments.some((n) => !Number.isInteger(n) || n < 0)) {
    return null;
  }

  const rootEntities = directChildElements(getEntitiesRoot(doc), "game_entity");
  let current: Element | undefined = rootEntities[segments[0]];
  if (!current) return null;

  for (let i = 1; i < segments.length; i++) {
    const children = getEntityChildren(current);
    current = children[segments[i]];
    if (!current) return null;
  }
  return current;
}

function findEntityElement(
  doc: Document,
  lookup: { entityPath?: string; matchName?: string }
): { el: Element; entityPath: string } | null {
  if (lookup.entityPath) {
    const el = resolveEntityByPath(doc, lookup.entityPath);
    if (el) return { el, entityPath: lookup.entityPath };
    return null;
  }

  if (lookup.matchName) {
    const targetLower = lookup.matchName.toLowerCase();
    const walk = (els: Element[], prefix: string): { el: Element; entityPath: string } | null => {
      for (let i = 0; i < els.length; i++) {
        const p = prefix ? `${prefix}/${i}` : `${i}`;
        const el = els[i];
        if ((el.getAttribute("name") || "").toLowerCase() === targetLower) {
          return { el, entityPath: p };
        }
        const found = walk(getEntityChildren(el), p);
        if (found) return found;
      }
      return null;
    };
    return walk(directChildElements(getEntitiesRoot(doc), "game_entity"), "");
  }

  return null;
}

export function getXSceneInfo(filePath: string): XSceneInfo {
  const { doc, rawSize } = loadXSceneDocument(filePath);
  const sceneEl = doc.documentElement;
  if (!sceneEl) {
    throw new Error(`Invalid .xscene XML (missing root element): ${filePath}`);
  }
  const entitiesEl = getEntitiesRoot(doc);
  const rootEntities = directChildElements(entitiesEl, "game_entity");

  const floraEl = firstDirectChild(sceneEl, "flora_bounding_rect");
  const floraBoundingRect = floraEl
    ? { min: floraEl.getAttribute("min") || "", max: floraEl.getAttribute("max") || "" }
    : null;

  const levelsEl = firstDirectChild(sceneEl, "levels");
  const levels = levelsEl
    ? directChildElements(levelsEl, "level").map((l) => ({
        name: l.getAttribute("name") || "",
        mask: l.getAttribute("mask") || "",
      }))
    : [];

  const envEl = firstDirectChild(sceneEl, "environment_properties");
  const environmentSummary: Record<string, string> = {};
  if (envEl) {
    for (const prop of directChildElements(envEl, "property")) {
      const n = prop.getAttribute("name");
      if (n) environmentSummary[n] = prop.getAttribute("value") || "";
    }
    const atmoEl = firstDirectChild(envEl, "atmosphere_properties");
    if (atmoEl) {
      for (const prop of directChildElements(atmoEl, "property")) {
        const n = prop.getAttribute("name");
        if (n) environmentSummary[`atmosphere.${n}`] = prop.getAttribute("value") || "";
      }
    }
  }

  const prefabCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  let totalEntityCount = 0;

  const walk = (els: Element[]) => {
    for (const el of els) {
      totalEntityCount++;
      const prefab = el.getAttribute("prefab") || el.getAttribute("old_prefab_name") || "";
      if (prefab && prefab !== "__empty_object") {
        prefabCounts.set(prefab, (prefabCounts.get(prefab) || 0) + 1);
      }
      const tagsEl = firstDirectChild(el, "tags");
      if (tagsEl) {
        for (const t of directChildElements(tagsEl, "tag")) {
          const tn = t.getAttribute("name");
          if (tn) tagCounts.set(tn, (tagCounts.get(tn) || 0) + 1);
        }
      }
      walk(getEntityChildren(el));
    }
  };
  walk(rootEntities);

  const fileSizeMB = Math.round((rawSize / (1024 * 1024)) * 1000) / 1000;
  const sizeWarning =
    fileSizeMB >= 8.0
      ? `警告: scene.xscene 体积为 ${fileSizeMB} MB，接近骑砍2约 9-11 MB 的稳定性上限。`
      : null;

  return {
    filePath,
    fileSizeBytes: rawSize,
    fileSizeMB,
    sizeWarning,
    sceneName: sceneEl.getAttribute("name") || path.basename(path.dirname(filePath)),
    version: sceneEl.getAttribute("version") || "",
    uniqueToken: sceneEl.getAttribute("unique_token") || "",
    revision: sceneEl.getAttribute("revision") || "",
    floraBoundingRect,
    levels,
    environmentSummary,
    hasTerrain: firstDirectChild(sceneEl, "terrain") !== null,
    rootEntityCount: rootEntities.length,
    totalEntityCount,
    topPrefabs: [...prefabCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([name, count]) => ({ name, count })),
    topTags: [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([name, count]) => ({ name, count })),
  };
}

export function listXSceneEntities(
  filePath: string,
  filters: {
    parentPath?: string;
    nameContains?: string;
    prefabContains?: string;
    tag?: string;
    scriptName?: string;
    metaMeshContains?: string;
    includeDescendants?: boolean;
    treeDepth?: number;
    offset?: number;
    limit?: number;
  }
) {
  const { doc } = loadXSceneDocument(filePath);
  const includeDescendants = filters.includeDescendants ?? true;
  const treeDepth = Math.max(0, Math.min(5, filters.treeDepth ?? 0));
  const offset = Math.max(0, filters.offset ?? 0);
  const limit = Math.max(1, Math.min(500, filters.limit ?? 100));

  const nameQ = filters.nameContains?.toLowerCase();
  const prefabQ = filters.prefabContains?.toLowerCase();
  const tagQ = filters.tag?.toLowerCase();
  const scriptQ = filters.scriptName?.toLowerCase();
  const meshQ = filters.metaMeshContains?.toLowerCase();

  let startNodes: Array<{ el: Element; path: string }>;
  if (filters.parentPath) {
    const parent = resolveEntityByPath(doc, filters.parentPath);
    if (!parent) {
      throw new Error(`Parent entityPath not found: ${filters.parentPath}`);
    }
    startNodes = getEntityChildren(parent).map((el, i) => ({
      el,
      path: `${filters.parentPath}/${i}`,
    }));
  } else {
    startNodes = directChildElements(getEntitiesRoot(doc), "game_entity").map((el, i) => ({
      el,
      path: `${i}`,
    }));
  }

  const allCandidates: Array<{ el: Element; path: string }> = [];
  const collect = (nodes: Array<{ el: Element; path: string }>) => {
    for (const node of nodes) {
      allCandidates.push(node);
      if (includeDescendants) {
        const children = getEntityChildren(node.el).map((el, i) => ({
          el,
          path: `${node.path}/${i}`,
        }));
        if (children.length > 0) collect(children);
      }
    }
  };
  collect(startNodes);

  let totalMatched = 0;
  const matched: XSceneEntitySummary[] = [];

  for (const { el, path: ePath } of allCandidates) {
    if (nameQ && !(el.getAttribute("name") || "").toLowerCase().includes(nameQ)) continue;

    if (prefabQ) {
      const p = (el.getAttribute("prefab") || "").toLowerCase();
      const op = (el.getAttribute("old_prefab_name") || "").toLowerCase();
      if (!p.includes(prefabQ) && !op.includes(prefabQ)) continue;
    }

    if (tagQ) {
      const tagsEl = firstDirectChild(el, "tags");
      const hasTag = tagsEl
        ? directChildElements(tagsEl, "tag").some(
            (t) => (t.getAttribute("name") || "").toLowerCase() === tagQ
          )
        : false;
      if (!hasTag) continue;
    }

    if (scriptQ) {
      const scriptsEl = firstDirectChild(el, "scripts");
      const hasScript = scriptsEl
        ? directChildElements(scriptsEl, "script").some(
            (s) => (s.getAttribute("name") || "").toLowerCase() === scriptQ
          )
        : false;
      if (!hasScript) continue;
    }

    if (meshQ) {
      const compsEl = firstDirectChild(el, "components");
      const hasMesh = compsEl
        ? directChildElements(compsEl, "meta_mesh_component").some((m) =>
            (m.getAttribute("name") || "").toLowerCase().includes(meshQ)
          )
        : false;
      if (!hasMesh) continue;
    }

    totalMatched++;
    if (totalMatched <= offset) continue;
    if (matched.length < limit) {
      matched.push(readEntitySummary(el, ePath, treeDepth));
    }
  }

  return {
    filePath,
    totalMatched,
    offset,
    limit,
    returned: matched.length,
    entities: matched,
  };
}

export function getXSceneEntity(
  filePath: string,
  lookup: { entityPath?: string; matchName?: string; childDepth?: number }
): XSceneEntityDetail {
  const { doc } = loadXSceneDocument(filePath);
  const found = findEntityElement(doc, lookup);
  if (!found) {
    throw new Error(
      `Entity not found in ${filePath} (entityPath=${lookup.entityPath ?? ""}, matchName=${lookup.matchName ?? ""})`
    );
  }
  const childDepth = Math.max(0, Math.min(4, lookup.childDepth ?? 1));
  return readEntityDetail(found.el, found.entityPath, childDepth);
}

function applyTransformToElement(
  doc: Document,
  entityEl: Element,
  spec: {
    position?: Partial<Vec3>;
    deltaPosition?: Partial<Vec3>;
    rotationEuler?: Partial<Vec3>;
    rotationDegrees?: Partial<Vec3>;
    scale?: Partial<Vec3> | number;
  },
  indent: string
): void {
  const hasAny =
    spec.position !== undefined ||
    spec.deltaPosition !== undefined ||
    spec.rotationEuler !== undefined ||
    spec.rotationDegrees !== undefined ||
    spec.scale !== undefined;

  if (!hasAny) return;

  const transformEl = getOrCreateChild(doc, entityEl, "transform", indent);
  let pos = parseVec3Attr(transformEl.getAttribute("position"), { x: 0, y: 0, z: 0 });
  let rot = parseVec3Attr(transformEl.getAttribute("rotation_euler"), { x: 0, y: 0, z: 0 });
  let scl = parseVec3Attr(transformEl.getAttribute("scale"), { x: 1, y: 1, z: 1 });

  if (spec.position) {
    pos = {
      x: spec.position.x ?? pos.x,
      y: spec.position.y ?? pos.y,
      z: spec.position.z ?? pos.z,
    };
  }
  if (spec.deltaPosition) {
    pos = {
      x: pos.x + (spec.deltaPosition.x ?? 0),
      y: pos.y + (spec.deltaPosition.y ?? 0),
      z: pos.z + (spec.deltaPosition.z ?? 0),
    };
  }

  if (spec.rotationEuler) {
    rot = {
      x: spec.rotationEuler.x ?? rot.x,
      y: spec.rotationEuler.y ?? rot.y,
      z: spec.rotationEuler.z ?? rot.z,
    };
  } else if (spec.rotationDegrees) {
    rot = {
      x: spec.rotationDegrees.x !== undefined ? spec.rotationDegrees.x * DEG_TO_RAD : rot.x,
      y: spec.rotationDegrees.y !== undefined ? spec.rotationDegrees.y * DEG_TO_RAD : rot.y,
      z: spec.rotationDegrees.z !== undefined ? spec.rotationDegrees.z * DEG_TO_RAD : rot.z,
    };
  }

  let scaleProvided = false;
  if (typeof spec.scale === "number") {
    scl = { x: spec.scale, y: spec.scale, z: spec.scale };
    scaleProvided = true;
  } else if (spec.scale) {
    scl = {
      x: spec.scale.x ?? scl.x,
      y: spec.scale.y ?? scl.y,
      z: spec.scale.z ?? scl.z,
    };
    scaleProvided = true;
  }

  transformEl.setAttribute("position", formatVec3Attr(pos));
  transformEl.setAttribute("rotation_euler", formatVec3Attr(rot));
  if (scaleProvided || transformEl.hasAttribute("scale")) {
    const isIdentityScale =
      Math.abs(scl.x - 1) < 1e-5 && Math.abs(scl.y - 1) < 1e-5 && Math.abs(scl.z - 1) < 1e-5;
    if (isIdentityScale && !transformEl.hasAttribute("scale")) {
      // omit default 1,1,1 unless already present
    } else {
      transformEl.setAttribute("scale", formatVec3Attr(scl));
    }
  }
}

export function createEntityInDoc(doc: Document, spec: CreateEntitySpec): XSceneEntityDetail {
  let container: Element;
  let newPath: string;
  let baseIndent: string;

  if (spec.parentPath) {
    const parentEl = resolveEntityByPath(doc, spec.parentPath);
    if (!parentEl) {
      throw new Error(`Parent entityPath not found: ${spec.parentPath}`);
    }
    const depth = spec.parentPath.split("/").length;
    baseIndent = "  ".repeat(depth * 2 + 2);
    container = getOrCreateChild(doc, parentEl, "children", baseIndent);
    const existingCount = directChildElements(container, "game_entity").length;
    newPath = `${spec.parentPath}/${existingCount}`;
    baseIndent += "  ";
  } else {
    container = getEntitiesRoot(doc);
    const existingCount = directChildElements(container, "game_entity").length;
    newPath = `${existingCount}`;
    baseIndent = "    ";
  }

  const el = doc.createElement("game_entity");
  if (spec.prefab) {
    el.setAttribute("prefab", spec.prefab);
    if (spec.name) el.setAttribute("name", spec.name);
  } else {
    el.setAttribute("name", spec.name || "new_entity");
    el.setAttribute("old_prefab_name", spec.oldPrefabName ?? "__empty_object");
  }
  if (spec.mobility) {
    el.setAttribute("mobility", spec.mobility);
  }

  const childIndent = baseIndent + "  ";

  if (spec.tags && spec.tags.length > 0) {
    const tagsEl = doc.createElement("tags");
    for (const tag of spec.tags) {
      const tEl = doc.createElement("tag");
      tEl.setAttribute("name", tag);
      appendElementIndented(doc, tagsEl, tEl, childIndent + "  ");
    }
    appendElementIndented(doc, el, tagsEl, childIndent);
  }

  applyTransformToElement(
    doc,
    el,
    {
      position: spec.position ?? { x: 0, y: 0, z: 0 },
      rotationEuler: spec.rotationEuler,
      rotationDegrees: spec.rotationDegrees,
      scale: spec.scale,
    },
    childIndent
  );

  if (spec.metaMeshes && spec.metaMeshes.length > 0) {
    const compsEl = doc.createElement("components");
    for (const mesh of spec.metaMeshes) {
      const mEl = doc.createElement("meta_mesh_component");
      mEl.setAttribute("name", mesh);
      appendElementIndented(doc, compsEl, mEl, childIndent + "  ");
    }
    appendElementIndented(doc, el, compsEl, childIndent);
  }

  if (spec.scripts && spec.scripts.length > 0) {
    const scriptsEl = doc.createElement("scripts");
    for (const sc of spec.scripts) {
      const sEl = doc.createElement("script");
      sEl.setAttribute("name", sc.name);
      if (sc.variables && Object.keys(sc.variables).length > 0) {
        const varsEl = doc.createElement("variables");
        for (const [k, v] of Object.entries(sc.variables)) {
          const vEl = doc.createElement("variable");
          vEl.setAttribute("name", k);
          vEl.setAttribute("value", String(v));
          appendElementIndented(doc, varsEl, vEl, childIndent + "      ");
        }
        appendElementIndented(doc, sEl, varsEl, childIndent + "    ");
      }
      appendElementIndented(doc, scriptsEl, sEl, childIndent + "  ");
    }
    appendElementIndented(doc, el, scriptsEl, childIndent);
  }

  appendElementIndented(doc, container, el, baseIndent);
  return readEntityDetail(el, newPath, 1);
}

export function updateEntityInDoc(doc: Document, spec: UpdateEntitySpec): XSceneEntityDetail {
  const found = findEntityElement(doc, { entityPath: spec.entityPath, matchName: spec.matchName });
  if (!found) {
    throw new Error(
      `Entity not found (entityPath=${spec.entityPath ?? ""}, matchName=${spec.matchName ?? ""})`
    );
  }
  const { el, entityPath } = found;
  const depth = entityPath.split("/").length;
  const childIndent = "  ".repeat(depth * 2 + 1);

  if (spec.newName !== undefined) el.setAttribute("name", spec.newName);
  if (spec.prefab !== undefined) {
    if (spec.prefab === "") el.removeAttribute("prefab");
    else el.setAttribute("prefab", spec.prefab);
  }
  if (spec.oldPrefabName !== undefined) el.setAttribute("old_prefab_name", spec.oldPrefabName);
  if (spec.mobility !== undefined) {
    if (spec.mobility === "") el.removeAttribute("mobility");
    else el.setAttribute("mobility", spec.mobility);
  }

  applyTransformToElement(
    doc,
    el,
    {
      position: spec.position,
      deltaPosition: spec.deltaPosition,
      rotationEuler: spec.rotationEuler,
      rotationDegrees: spec.rotationDegrees,
      scale: spec.scale,
    },
    childIndent
  );

  // Tags update
  if (spec.tags) {
    const tagsEl = getOrCreateChild(doc, el, "tags", childIndent);
    if (spec.tags.set) {
      for (const old of directChildElements(tagsEl, "tag")) {
        removeElementClean(old);
      }
      for (const t of spec.tags.set) {
        const tEl = doc.createElement("tag");
        tEl.setAttribute("name", t);
        appendElementIndented(doc, tagsEl, tEl, childIndent + "  ");
      }
    }
    if (spec.tags.add) {
      const existing = new Set(
        directChildElements(tagsEl, "tag").map((t) => t.getAttribute("name") || "")
      );
      for (const t of spec.tags.add) {
        if (!existing.has(t)) {
          const tEl = doc.createElement("tag");
          tEl.setAttribute("name", t);
          appendElementIndented(doc, tagsEl, tEl, childIndent + "  ");
          existing.add(t);
        }
      }
    }
    if (spec.tags.remove) {
      const remSet = new Set(spec.tags.remove);
      for (const old of directChildElements(tagsEl, "tag")) {
        if (remSet.has(old.getAttribute("name") || "")) {
          removeElementClean(old);
        }
      }
    }
  }

  // MetaMeshes update
  if (spec.metaMeshes) {
    const compsEl = getOrCreateChild(doc, el, "components", childIndent);
    if (spec.metaMeshes.set) {
      for (const old of directChildElements(compsEl, "meta_mesh_component")) {
        removeElementClean(old);
      }
      for (const m of spec.metaMeshes.set) {
        const mEl = doc.createElement("meta_mesh_component");
        mEl.setAttribute("name", m);
        appendElementIndented(doc, compsEl, mEl, childIndent + "  ");
      }
    }
    if (spec.metaMeshes.add) {
      for (const m of spec.metaMeshes.add) {
        const mEl = doc.createElement("meta_mesh_component");
        mEl.setAttribute("name", m);
        appendElementIndented(doc, compsEl, mEl, childIndent + "  ");
      }
    }
    if (spec.metaMeshes.remove) {
      const remSet = new Set(spec.metaMeshes.remove);
      for (const old of directChildElements(compsEl, "meta_mesh_component")) {
        if (remSet.has(old.getAttribute("name") || "")) {
          removeElementClean(old);
        }
      }
    }
  }

  // Scripts & variables update
  if (spec.scripts) {
    const scriptsEl = getOrCreateChild(doc, el, "scripts", childIndent);

    if (spec.scripts.remove) {
      const remLower = new Set(spec.scripts.remove.map((s) => s.toLowerCase()));
      for (const sEl of directChildElements(scriptsEl, "script")) {
        if (remLower.has((sEl.getAttribute("name") || "").toLowerCase())) {
          removeElementClean(sEl);
        }
      }
    }

    if (spec.scripts.add) {
      for (const sc of spec.scripts.add) {
        const existing = directChildElements(scriptsEl, "script").find(
          (s) => (s.getAttribute("name") || "").toLowerCase() === sc.name.toLowerCase()
        );
        const sEl = existing ?? doc.createElement("script");
        if (!existing) {
          sEl.setAttribute("name", sc.name);
          appendElementIndented(doc, scriptsEl, sEl, childIndent + "  ");
        }
        if (sc.variables && Object.keys(sc.variables).length > 0) {
          const varsEl = getOrCreateChild(doc, sEl, "variables", childIndent + "    ");
          for (const [k, v] of Object.entries(sc.variables)) {
            let vEl = directChildElements(varsEl, "variable").find(
              (x) => x.getAttribute("name") === k
            );
            if (!vEl) {
              vEl = doc.createElement("variable");
              vEl.setAttribute("name", k);
              appendElementIndented(doc, varsEl, vEl, childIndent + "      ");
            }
            vEl.setAttribute("value", String(v));
          }
        }
      }
    }

    if (spec.scripts.setVariables) {
      for (const sv of spec.scripts.setVariables) {
        let sEl = directChildElements(scriptsEl, "script").find(
          (s) => (s.getAttribute("name") || "").toLowerCase() === sv.scriptName.toLowerCase()
        );
        if (!sEl) {
          sEl = doc.createElement("script");
          sEl.setAttribute("name", sv.scriptName);
          appendElementIndented(doc, scriptsEl, sEl, childIndent + "  ");
        }
        const varsEl = getOrCreateChild(doc, sEl, "variables", childIndent + "    ");
        let vEl = directChildElements(varsEl, "variable").find(
          (x) => x.getAttribute("name") === sv.fieldName
        );
        if (!vEl) {
          vEl = doc.createElement("variable");
          vEl.setAttribute("name", sv.fieldName);
          appendElementIndented(doc, varsEl, vEl, childIndent + "      ");
        }
        vEl.setAttribute("value", String(sv.value));
      }
    }

    if (spec.scripts.removeVariables) {
      for (const rv of spec.scripts.removeVariables) {
        const sEl = directChildElements(scriptsEl, "script").find(
          (s) => (s.getAttribute("name") || "").toLowerCase() === rv.scriptName.toLowerCase()
        );
        if (!sEl) continue;
        const varsEl = firstDirectChild(sEl, "variables");
        if (!varsEl) continue;
        for (const vEl of directChildElements(varsEl, "variable")) {
          if (vEl.getAttribute("name") === rv.fieldName) {
            removeElementClean(vEl);
          }
        }
      }
    }
  }

  return readEntityDetail(el, entityPath, 1);
}

export function deleteEntityInDoc(
  doc: Document,
  lookup: { entityPath?: string; matchName?: string }
): { deleted: true; entityPath: string; name: string; prefab: string } {
  const found = findEntityElement(doc, lookup);
  if (!found) {
    throw new Error(
      `Entity not found for deletion (entityPath=${lookup.entityPath ?? ""}, matchName=${lookup.matchName ?? ""})`
    );
  }
  const name = found.el.getAttribute("name") || "";
  const prefab = found.el.getAttribute("prefab") || "";
  removeElementClean(found.el);
  return { deleted: true, entityPath: found.entityPath, name, prefab };
}
