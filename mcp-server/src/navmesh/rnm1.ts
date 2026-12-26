import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";
import { createBackupCopy } from "../config.js";

export interface NavVertex {
  x: number;
  y: number;
  z: number;
}

export interface NavEdge {
  f0: number;
  v0: number;
  v1: number;
  f1: number;
  f2: number;
  flags: number;
}

export interface NavFace {
  verts: number[];
  edges: number[];
  faceGroupId: number;
  fieldA: number;
  fieldB: number;
  costRaw: number; // IEEE-754 float bits as int32 (0 = default cost)
  levelMask: number; // -1 (0xFFFFFFFF) or 15
  extraFlag: number; // uint8 (0 = normal)
}

export type NavMeshMagic = "NMG7" | "NMG8" | "NMG9";

export const SUPPORTED_NAVMESH_MAGICS: ReadonlySet<string> = new Set([
  "NMG7",
  "NMG8",
  "NMG9",
]);

export interface NavMeshData {
  magic: NavMeshMagic;
  vertices: NavVertex[];
  edges: NavEdge[];
  faces: NavFace[];
  tail: Buffer; // 260 bytes (int32=32 + 256 zero bytes)
}

export type ZoneShape =
  | { type: "rect"; minX: number; maxX: number; minY: number; maxY: number }
  | { type: "circle"; x: number; y: number; radius: number }
  | { type: "polygon"; points: Array<{ x: number; y: number } | [number, number]> };

// ============================================================================
// Pure-JS Standard LZ4 Raw Block Codec (compatible with Bannerlord RNM1)
// ============================================================================

export function lz4DecompressBlock(src: Buffer, startOffset: number, expectedLen: number): Buffer {
  const out = Buffer.alloc(expectedLen);
  let ip = startOffset;
  let op = 0;

  while (ip < src.length && op < expectedLen) {
    const token = src[ip++];
    let litLen = token >> 4;
    if (litLen === 15) {
      let s: number;
      do {
        if (ip >= src.length) throw new Error("Unexpected EOF in LZ4 literal length");
        s = src[ip++];
        litLen += s;
      } while (s === 255);
    }
    if (ip + litLen > src.length || op + litLen > expectedLen) {
      throw new Error(`LZ4 literal overflow (ip=${ip}, litLen=${litLen}, op=${op}, expected=${expectedLen})`);
    }
    src.copy(out, op, ip, ip + litLen);
    ip += litLen;
    op += litLen;

    if (op >= expectedLen || ip >= src.length) break;

    if (ip + 2 > src.length) throw new Error("Unexpected EOF in LZ4 match offset");
    const offset = src.readUInt16LE(ip);
    ip += 2;
    if (offset === 0 || offset > op) {
      throw new Error(`Invalid LZ4 match offset ${offset} at op=${op}`);
    }

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let s: number;
      do {
        if (ip >= src.length) throw new Error("Unexpected EOF in LZ4 match length");
        s = src[ip++];
        matchLen += s;
      } while (s === 255);
    }
    if (op + matchLen > expectedLen) {
      throw new Error(`LZ4 match overflow (op=${op}, matchLen=${matchLen}, expected=${expectedLen})`);
    }
    for (let i = 0; i < matchLen; i++) {
      out[op] = out[op - offset];
      op++;
    }
  }

  if (op !== expectedLen) {
    throw new Error(`LZ4 decompressed size mismatch: got ${op}, expected ${expectedLen}`);
  }
  return out;
}

export function lz4CompressBlock(src: Buffer): Buffer {
  const srcLen = src.length;
  if (srcLen === 0) return Buffer.alloc(0);

  // Fast hash-table LZ4 block encoder
  const HASH_BITS = 16;
  const HASH_SIZE = 1 << HASH_BITS;
  const hashTable = new Int32Array(HASH_SIZE).fill(-1);

  // Worst-case bound: srcLen + srcLen/255 + 16
  const out = Buffer.allocUnsafe(srcLen + Math.ceil(srcLen / 255) + 32);
  let ip = 0;
  let anchor = 0;
  let op = 0;
  const mflimit = srcLen - 12;
  const matchLimit = srcLen - 5;

  const hash4 = (pos: number): number => {
    const v =
      (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
    return (Math.imul(v, 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
  };

  while (ip < mflimit) {
    const h = hash4(ip);
    const ref = hashTable[h];
    hashTable[h] = ip;

    if (
      ref >= 0 &&
      ip - ref <= 65535 &&
      src[ref] === src[ip] &&
      src[ref + 1] === src[ip + 1] &&
      src[ref + 2] === src[ip + 2] &&
      src[ref + 3] === src[ip + 3]
    ) {
      let matchLen = 4;
      while (ip + matchLen < matchLimit && src[ref + matchLen] === src[ip + matchLen]) {
        matchLen++;
      }

      const litLen = ip - anchor;
      const tokenPos = op++;
      let token = litLen >= 15 ? 0xf0 : litLen << 4;
      const mCode = matchLen - 4;
      token |= mCode >= 15 ? 0x0f : mCode;
      out[tokenPos] = token;

      if (litLen >= 15) {
        let rem = litLen - 15;
        while (rem >= 255) {
          out[op++] = 255;
          rem -= 255;
        }
        out[op++] = rem;
      }

      if (litLen > 0) {
        src.copy(out, op, anchor, anchor + litLen);
        op += litLen;
      }

      const offset = ip - ref;
      out[op++] = offset & 0xff;
      out[op++] = (offset >> 8) & 0xff;

      if (mCode >= 15) {
        let rem = mCode - 15;
        while (rem >= 255) {
          out[op++] = 255;
          rem -= 255;
        }
        out[op++] = rem;
      }

      ip += matchLen;
      anchor = ip;
      continue;
    }

    ip++;
  }

  // Emit trailing literals
  const lastLit = srcLen - anchor;
  const tokenPos = op++;
  out[tokenPos] = lastLit >= 15 ? 0xf0 : lastLit << 4;
  if (lastLit >= 15) {
    let rem = lastLit - 15;
    while (rem >= 255) {
      out[op++] = 255;
      rem -= 255;
    }
    out[op++] = rem;
  }
  if (lastLit > 0) {
    src.copy(out, op, anchor, srcLen);
    op += lastLit;
  }

  return out.subarray(0, op);
}

// ============================================================================
// RNM1 + NMG9 Binary Reader & Writer
// ============================================================================

export function defaultNmg9Tail(): Buffer {
  const tail = Buffer.alloc(260, 0);
  tail.writeInt32LE(32, 0);
  return tail;
}

export function sniffNavMeshFormat(filePath: string): {
  wrapperMagic: string;
  payloadMagic: string;
  uncompressedSize: number;
  supported: boolean;
} {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 52) {
    return {
      wrapperMagic: buf.toString("ascii", 0, Math.min(4, buf.length)),
      payloadMagic: "TOO_SMALL",
      uncompressedSize: 0,
      supported: false,
    };
  }
  const wrapperMagic = buf.toString("ascii", 0, 4);
  if (wrapperMagic !== "RNM1") {
    return {
      wrapperMagic,
      payloadMagic: "UNWRAPPED",
      uncompressedSize: 0,
      supported: false,
    };
  }
  const uncompressedSize = Number(buf.readBigUInt64LE(16));
  const raw = lz4DecompressBlock(buf, 48, uncompressedSize);
  const payloadMagic = raw.toString("ascii", 0, 4);
  return {
    wrapperMagic,
    payloadMagic,
    uncompressedSize,
    supported: SUPPORTED_NAVMESH_MAGICS.has(payloadMagic),
  };
}

export function readNavMeshBin(filePath: string): NavMeshData {
  if (!fs.existsSync(filePath)) {
    throw new Error(`navmesh.bin not found: ${filePath}`);
  }
  const buf = fs.readFileSync(filePath);
  if (buf.length < 52) {
    throw new Error(`navmesh.bin too small (${buf.length} bytes): ${filePath}`);
  }

  const wrapperMagic = buf.toString("ascii", 0, 4);
  if (wrapperMagic !== "RNM1") {
    throw new Error(`[FormatProtectionLock] Unsupported navmesh.bin wrapper magic '${wrapperMagic}' (expected 'RNM1')`);
  }

  const uncompressedSize = Number(buf.readBigUInt64LE(16));
  const raw = lz4DecompressBlock(buf, 48, uncompressedSize);

  const nmgMagic = raw.toString("ascii", 0, 4);
  if (!SUPPORTED_NAVMESH_MAGICS.has(nmgMagic)) {
    throw new Error(
      `[FormatProtectionLock] Unsupported navmesh payload format '${nmgMagic}'. Only NMG7, NMG8, and NMG9 (Bannerlord v1.4.8+) are supported.`
    );
  }
  const magic = nmgMagic as NavMeshMagic;
  const hasEdgeFlags = magic === "NMG9";
  const hasExtraFlag = magic !== "NMG7";

  let p = 4;
  const numVerts = raw.readInt32LE(p);
  p += 4;
  const vertices: NavVertex[] = new Array(numVerts);
  for (let i = 0; i < numVerts; i++) {
    vertices[i] = {
      x: raw.readFloatLE(p),
      y: raw.readFloatLE(p + 4),
      z: raw.readFloatLE(p + 8),
    };
    p += 12;
  }

  const numEdges = raw.readInt32LE(p);
  p += 4;
  const edges: NavEdge[] = new Array(numEdges);
  for (let i = 0; i < numEdges; i++) {
    edges[i] = {
      f0: raw.readInt32LE(p),
      v0: raw.readInt32LE(p + 4),
      v1: raw.readInt32LE(p + 8),
      f1: raw.readInt32LE(p + 12),
      f2: raw.readInt32LE(p + 16),
      flags: hasEdgeFlags ? raw.readInt32LE(p + 20) : 0,
    };
    p += hasEdgeFlags ? 24 : 20;
  }

  const numFaces = raw.readInt32LE(p);
  p += 4;
  const faces: NavFace[] = new Array(numFaces);
  for (let i = 0; i < numFaces; i++) {
    const n = raw.readInt32LE(p);
    p += 4;
    if (n < 3 || n > 128) {
      throw new Error(`Invalid vertex count (${n}) in ${magic} face ${i}`);
    }
    const verts: number[] = new Array(n);
    for (let k = 0; k < n; k++) {
      verts[k] = raw.readInt32LE(p);
      p += 4;
    }
    const fEdges: number[] = new Array(n);
    for (let k = 0; k < n; k++) {
      fEdges[k] = raw.readInt32LE(p);
      p += 4;
    }
    const faceGroupId = raw.readInt32LE(p);
    const fieldA = raw.readInt32LE(p + 4);
    const fieldB = raw.readInt32LE(p + 8);
    const costRaw = raw.readInt32LE(p + 12);
    const levelMask = raw.readInt32LE(p + 16);
    const extraFlag = hasExtraFlag ? raw.readUInt8(p + 20) : 0;
    p += hasExtraFlag ? 21 : 20;

    faces[i] = {
      verts,
      edges: fEdges,
      faceGroupId,
      fieldA,
      fieldB,
      costRaw,
      levelMask,
      extraFlag,
    };
  }

  const tail = p < raw.length ? Buffer.from(raw.subarray(p)) : defaultNmg9Tail();

  return {
    magic,
    vertices,
    edges,
    faces,
    tail,
  };
}

export function serializeNavMeshBin(mesh: NavMeshData): Buffer {
  if (!SUPPORTED_NAVMESH_MAGICS.has(mesh.magic)) {
    throw new Error(`[FormatProtectionLock] Cannot serialize unsupported navmesh magic '${String(mesh.magic)}'`);
  }
  const hasEdgeFlags = mesh.magic === "NMG9";
  const hasExtraFlag = mesh.magic !== "NMG7";
  const edgeSize = hasEdgeFlags ? 24 : 20;
  const faceExtraSize = hasExtraFlag ? 21 : 20;
  const tail = mesh.tail && mesh.tail.length >= 260 ? mesh.tail : defaultNmg9Tail();

  let faceBytes = 4;
  for (const f of mesh.faces) {
    faceBytes += 4 + f.verts.length * 8 + faceExtraSize;
  }

  const totalUncomp =
    4 + // NMG7 / NMG8 / NMG9
    4 + mesh.vertices.length * 12 +
    4 + mesh.edges.length * edgeSize +
    faceBytes +
    tail.length;

  const raw = Buffer.alloc(totalUncomp);
  let p = 0;
  raw.write(mesh.magic, p, "ascii");
  p += 4;

  raw.writeInt32LE(mesh.vertices.length, p);
  p += 4;
  for (const v of mesh.vertices) {
    raw.writeFloatLE(v.x, p);
    raw.writeFloatLE(v.y, p + 4);
    raw.writeFloatLE(v.z, p + 8);
    p += 12;
  }

  raw.writeInt32LE(mesh.edges.length, p);
  p += 4;
  for (const e of mesh.edges) {
    raw.writeInt32LE(e.f0, p);
    raw.writeInt32LE(e.v0, p + 4);
    raw.writeInt32LE(e.v1, p + 8);
    raw.writeInt32LE(e.f1, p + 12);
    raw.writeInt32LE(e.f2, p + 16);
    if (hasEdgeFlags) {
      raw.writeInt32LE(e.flags, p + 20);
    }
    p += edgeSize;
  }

  raw.writeInt32LE(mesh.faces.length, p);
  p += 4;
  for (const f of mesh.faces) {
    raw.writeInt32LE(f.verts.length, p);
    p += 4;
    for (const vi of f.verts) {
      raw.writeInt32LE(vi, p);
      p += 4;
    }
    for (const ei of f.edges) {
      raw.writeInt32LE(ei, p);
      p += 4;
    }
    raw.writeInt32LE(f.faceGroupId, p);
    raw.writeInt32LE(f.fieldA, p + 4);
    raw.writeInt32LE(f.fieldB, p + 8);
    raw.writeInt32LE(f.costRaw, p + 12);
    raw.writeInt32LE(f.levelMask, p + 16);
    if (hasExtraFlag) {
      raw.writeUInt8(f.extraFlag & 0xff, p + 20);
    }
    p += faceExtraSize;
  }

  tail.copy(raw, p);
  p += tail.length;

  const compressed = lz4CompressBlock(raw);
  const payloadLen = 40 + compressed.length; // bytes after RNM1 + u32 payloadLen
  const out = Buffer.alloc(48 + compressed.length);
  out.write("RNM1", 0, "ascii");
  out.writeUInt32LE(payloadLen, 4);
  out.writeBigUInt64LE(3n, 8);
  out.writeBigUInt64LE(BigInt(raw.length), 16);
  out.writeBigUInt64LE(BigInt(payloadLen), 24);
  // bytes 32..47 remain 0
  compressed.copy(out, 48);

  return out;
}

export function writeNavMeshBin(
  config: AppConfig,
  filePath: string,
  mesh: NavMeshData,
  opts?: { allowFormatUpgrade?: boolean }
): { filePath: string; backupPath: string | null; fileSizeBytes: number; format: NavMeshMagic; vertexCount: number; edgeCount: number; faceCount: number } {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let backupPath: string | null = null;
  if (fs.existsSync(filePath)) {
    const existingFmt = sniffNavMeshFormat(filePath);
    if (!existingFmt.supported) {
      throw new Error(
        `[FormatProtectionLock] Refusing to overwrite existing navmesh.bin (${existingFmt.wrapperMagic}/${existingFmt.payloadMagic}) with ${mesh.magic} to prevent engine load crash.`
      );
    }
    if (!opts?.allowFormatUpgrade && existingFmt.payloadMagic !== mesh.magic) {
      throw new Error(
        `[FormatProtectionLock] Refusing to mutate existing ${existingFmt.payloadMagic} navmesh.bin header into ${mesh.magic} without allowFormatUpgrade=true.`
      );
    }
    backupPath = createBackupCopy(config, filePath);
  }

  const bin = serializeNavMeshBin(mesh);
  const tmp = path.join(dir, `.tmp_navmesh_${process.pid}_${Date.now()}.bin`);
  fs.writeFileSync(tmp, bin);
  fs.renameSync(tmp, filePath);

  return {
    filePath,
    backupPath,
    fileSizeBytes: bin.length,
    format: mesh.magic,
    vertexCount: mesh.vertices.length,
    edgeCount: mesh.edges.length,
    faceCount: mesh.faces.length,
  };
}

// ============================================================================
// Geometry, Topology, Inspection, Generation, Mark Walkable/Unwalkable & A*
// ============================================================================

export function pointInZone(x: number, y: number, zone: ZoneShape): boolean {
  if (zone.type === "rect") {
    const minX = Math.min(zone.minX, zone.maxX);
    const maxX = Math.max(zone.minX, zone.maxX);
    const minY = Math.min(zone.minY, zone.maxY);
    const maxY = Math.max(zone.minY, zone.maxY);
    return x >= minX && x <= maxX && y >= minY && y <= maxY;
  }
  if (zone.type === "circle") {
    const dx = x - zone.x;
    const dy = y - zone.y;
    return dx * dx + dy * dy <= zone.radius * zone.radius;
  }
  if (zone.type === "polygon" && zone.points.length >= 3) {
    let inside = false;
    const pts = zone.points.map((pt) => (Array.isArray(pt) ? { x: pt[0], y: pt[1] } : pt));
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x, yi = pts[i].y;
      const xj = pts[j].x, yj = pts[j].y;
      const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }
  return false;
}

export function pointInAnyZone(x: number, y: number, zones?: ZoneShape[]): boolean {
  if (!zones || zones.length === 0) return false;
  return zones.some((z) => pointInZone(x, y, z));
}

function getZoneBounds(zones: ZoneShape[]): { minX: number; maxX: number; minY: number; maxY: number } {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const z of zones) {
    if (z.type === "rect") {
      minX = Math.min(minX, z.minX, z.maxX);
      maxX = Math.max(maxX, z.minX, z.maxX);
      minY = Math.min(minY, z.minY, z.maxY);
      maxY = Math.max(maxY, z.minY, z.maxY);
    } else if (z.type === "circle") {
      minX = Math.min(minX, z.x - z.radius);
      maxX = Math.max(maxX, z.x + z.radius);
      minY = Math.min(minY, z.y - z.radius);
      maxY = Math.max(maxY, z.y + z.radius);
    } else if (z.type === "polygon") {
      for (const pt of z.points) {
        const px = Array.isArray(pt) ? pt[0] : pt.x;
        const py = Array.isArray(pt) ? pt[1] : pt.y;
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
      }
    }
  }
  return { minX, maxX, minY, maxY };
}

function faceCentroid(mesh: NavMeshData, face: NavFace): NavVertex {
  let x = 0, y = 0, z = 0;
  for (const vi of face.verts) {
    const v = mesh.vertices[vi];
    x += v.x;
    y += v.y;
    z += v.z;
  }
  const n = Math.max(1, face.verts.length);
  return { x: x / n, y: y / n, z: z / n };
}

function pointInFaceXY(mesh: NavMeshData, face: NavFace, px: number, py: number): boolean {
  const n = face.verts.length;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const vi = mesh.vertices[face.verts[i]];
    const vj = mesh.vertices[face.verts[j]];
    const intersect =
      vi.y > py !== vj.y > py && px < ((vj.x - vi.x) * (py - vi.y)) / (vj.y - vi.y + 1e-12) + vi.x;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Rebuilds clean, deduplicated undirected edge list and compact vertex indices for NMG9.
 */
export function rebuildTopology(
  vertices: NavVertex[],
  rawFaces: Array<{
    verts: number[];
    faceGroupId?: number;
    fieldA?: number;
    fieldB?: number;
    costRaw?: number;
    levelMask?: number;
    extraFlag?: number;
  }>,
  tail?: Buffer,
  magic: NavMeshMagic = "NMG9"
): NavMeshData {
  // Compact used vertices
  const oldToNew = new Map<number, number>();
  const newVerts: NavVertex[] = [];
  const mapV = (oldIdx: number): number => {
    let ni = oldToNew.get(oldIdx);
    if (ni === undefined) {
      ni = newVerts.length;
      oldToNew.set(oldIdx, ni);
      newVerts.push(vertices[oldIdx]);
    }
    return ni;
  };

  const edgeMap = new Map<string, number>();
  const newEdges: NavEdge[] = [];
  const getOrAddEdge = (a: number, b: number): number => {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = `${lo}_${hi}`;
    let ei = edgeMap.get(key);
    if (ei === undefined) {
      ei = newEdges.length;
      edgeMap.set(key, ei);
      newEdges.push({ f0: -1, v0: a, v1: b, f1: -1, f2: -1, flags: 0 });
    }
    return ei;
  };

  const newFaces: NavFace[] = [];
  for (const rf of rawFaces) {
    if (rf.verts.length < 3) continue;
    const mappedVerts = rf.verts.map(mapV);
    const faceEdges: number[] = new Array(mappedVerts.length);
    for (let k = 0; k < mappedVerts.length; k++) {
      const a = mappedVerts[k];
      const b = mappedVerts[(k + 1) % mappedVerts.length];
      faceEdges[k] = getOrAddEdge(a, b);
    }
    newFaces.push({
      verts: mappedVerts,
      edges: faceEdges,
      faceGroupId: rf.faceGroupId ?? 2,
      fieldA: rf.fieldA ?? 0,
      fieldB: rf.fieldB ?? 0,
      costRaw: rf.costRaw ?? 0,
      levelMask: rf.levelMask ?? -1,
      extraFlag: rf.extraFlag ?? 0,
    });
  }

  return {
    magic,
    vertices: newVerts,
    edges: newEdges,
    faces: newFaces,
    tail: tail ?? defaultNmg9Tail(),
  };
}

function buildAdjacencyAndIslands(mesh: NavMeshData): {
  adj: number[][];
  islandOfFace: Int32Array;
  islandSizes: Map<number, number>;
} {
  const nf = mesh.faces.length;
  const adj: number[][] = Array.from({ length: nf }, () => []);

  // Group faces sharing undirected vertex pairs (handles both shared edge indices and shared vertex indices)
  const pairToFaces = new Map<string, number[]>();
  for (let fi = 0; fi < nf; fi++) {
    const verts = mesh.faces[fi].verts;
    const n = verts.length;
    for (let k = 0; k < n; k++) {
      const a = verts[k];
      const b = verts[(k + 1) % n];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      let list = pairToFaces.get(key);
      if (!list) {
        list = [];
        pairToFaces.set(key, list);
      }
      list.push(fi);
    }
  }

  for (const list of pairToFaces.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        adj[list[i]].push(list[j]);
        adj[list[j]].push(list[i]);
      }
    }
  }

  const islandOfFace = new Int32Array(nf).fill(-1);
  const islandSizes = new Map<number, number>();
  let nextIsland = 0;

  for (let fi = 0; fi < nf; fi++) {
    if (islandOfFace[fi] !== -1) continue;
    const isl = nextIsland++;
    let count = 0;
    const queue = [fi];
    islandOfFace[fi] = isl;
    for (let qi = 0; qi < queue.length; qi++) {
      const cur = queue[qi];
      count++;
      for (const nb of adj[cur]) {
        if (islandOfFace[nb] === -1) {
          islandOfFace[nb] = isl;
          queue.push(nb);
        }
      }
    }
    islandSizes.set(isl, count);
  }

  return { adj, islandOfFace, islandSizes };
}

export function inspectNavMesh(mesh: NavMeshData, filePath: string) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const v of mesh.vertices) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
  }

  const groupCounts: Record<string, number> = {};
  for (const f of mesh.faces) {
    const k = String(f.faceGroupId);
    groupCounts[k] = (groupCounts[k] || 0) + 1;
  }

  const { islandSizes } = buildAdjacencyAndIslands(mesh);
  const topIslands = [...islandSizes.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([islandId, faces]) => ({ islandId, faces }));

  return {
    filePath,
    format: mesh.magic,
    vertexCount: mesh.vertices.length,
    edgeCount: mesh.edges.length,
    faceCount: mesh.faces.length,
    bounds:
      mesh.vertices.length > 0
        ? {
            minX: Math.round(minX * 1000) / 1000,
            maxX: Math.round(maxX * 1000) / 1000,
            minY: Math.round(minY * 1000) / 1000,
            maxY: Math.round(maxY * 1000) / 1000,
            minZ: Math.round(minZ * 1000) / 1000,
            maxZ: Math.round(maxZ * 1000) / 1000,
          }
        : null,
    faceGroupCounts: groupCounts,
    islandCount: islandSizes.size,
    topIslands,
  };
}

export function generateGridNavMesh(opts: {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  cellSize: number;
  faceGroupId?: number;
  walkableZones?: ZoneShape[];
  unwalkableZones?: ZoneShape[];
  maxSlopeDegrees?: number;
  heightAt: (col: number, row: number, x: number, y: number) => { z: number; slopeDeg: number };
}): NavMeshData {
  const cellSize = Math.max(0.5, opts.cellSize);
  const cols = Math.max(1, Math.ceil((opts.maxX - opts.minX) / cellSize));
  const rows = Math.max(1, Math.ceil((opts.maxY - opts.minY) / cellSize));
  const maxSlope = opts.maxSlopeDegrees ?? 42;
  const faceGroupId = opts.faceGroupId ?? 2;

  const vCols = cols + 1;
  const vRows = rows + 1;
  const vertices: NavVertex[] = new Array(vCols * vRows);
  const slopes = new Float32Array(vCols * vRows);

  for (let r = 0; r < vRows; r++) {
    const y = Math.min(opts.maxY, opts.minY + r * cellSize);
    for (let c = 0; c < vCols; c++) {
      const x = Math.min(opts.maxX, opts.minX + c * cellSize);
      const sample = opts.heightAt(c, r, x, y);
      const idx = r * vCols + c;
      vertices[idx] = { x, y, z: sample.z };
      slopes[idx] = sample.slopeDeg;
    }
  }

  const rawFaces: Array<{ verts: number[]; faceGroupId: number }> = [];
  const hasWhitelist = Boolean(opts.walkableZones && opts.walkableZones.length > 0);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i00 = r * vCols + c;
      const i10 = r * vCols + (c + 1);
      const i11 = (r + 1) * vCols + (c + 1);
      const i01 = (r + 1) * vCols + c;

      const cx = (vertices[i00].x + vertices[i11].x) * 0.5;
      const cy = (vertices[i00].y + vertices[i11].y) * 0.5;

      // Filter by slope
      const avgSlope = (slopes[i00] + slopes[i10] + slopes[i11] + slopes[i01]) * 0.25;
      if (avgSlope > maxSlope) continue;

      // Filter by walkable whitelist (if supplied)
      if (hasWhitelist && !pointInAnyZone(cx, cy, opts.walkableZones)) continue;

      // Filter by unwalkable blockouts
      if (pointInAnyZone(cx, cy, opts.unwalkableZones)) continue;

      // CCW quad in XY plane: (x0,y0) -> (x1,y0) -> (x1,y1) -> (x0,y1)
      rawFaces.push({
        verts: [i00, i10, i11, i01],
        faceGroupId,
      });
    }
  }

  return rebuildTopology(vertices, rawFaces);
}

export function markNavMeshAreas(
  mesh: NavMeshData,
  opts: {
    walkable: boolean;
    zones: ZoneShape[];
    unwalkableMode?: "cutout" | "set_group";
    targetFaceGroupId?: number;
    cellSize?: number;
    baseHeight?: number;
    heightLookup?: (x: number, y: number) => number;
  }
): { mesh: NavMeshData; removedFaces: number; addedFaces: number; modifiedFaces: number } {
  if (!opts.walkable) {
    const mode = opts.unwalkableMode ?? "cutout";
    if (mode === "set_group") {
      const targetGroup = opts.targetFaceGroupId ?? 100;
      let modified = 0;
      const nextFaces = mesh.faces.map((f) => {
        const c = faceCentroid(mesh, f);
        if (pointInAnyZone(c.x, c.y, opts.zones)) {
          modified++;
          return { ...f, faceGroupId: targetGroup };
        }
        return f;
      });
      return {
        mesh: rebuildTopology(mesh.vertices, nextFaces, mesh.tail, mesh.magic),
        removedFaces: 0,
        addedFaces: 0,
        modifiedFaces: modified,
      };
    }

    // Cutout mode: remove faces whose center or any vertex lies inside unwalkable zone
    const kept: NavFace[] = [];
    let removed = 0;
    for (const f of mesh.faces) {
      const c = faceCentroid(mesh, f);
      if (pointInAnyZone(c.x, c.y, opts.zones)) {
        removed++;
      } else {
        kept.push(f);
      }
    }
    return {
      mesh: rebuildTopology(mesh.vertices, kept, mesh.tail, mesh.magic),
      removedFaces: removed,
      addedFaces: 0,
      modifiedFaces: 0,
    };
  }

  // walkable === true: add new walkable faces covering the zones and stitch to existing boundary vertices!
  const cellSize = Math.max(0.5, opts.cellSize ?? 2.0);
  const groupId = opts.targetFaceGroupId ?? 2;
  const bounds = getZoneBounds(opts.zones);
  const snapTol = cellSize * 0.65;
  const snapTolSq = snapTol * snapTol;

  const vertices = mesh.vertices.map((v) => ({ ...v }));
  const faces: Array<{
    verts: number[];
    faceGroupId?: number;
    fieldA?: number;
    fieldB?: number;
    costRaw?: number;
    levelMask?: number;
    extraFlag?: number;
  }> = mesh.faces.map((f) => ({ ...f }));

  // First ensure any existing faces inside the zone have the walkable groupId
  let modified = 0;
  for (const f of faces) {
    const c = faceCentroid({ ...mesh, vertices }, f as NavFace);
    if (pointInAnyZone(c.x, c.y, opts.zones) && f.faceGroupId !== groupId) {
      f.faceGroupId = groupId;
      modified++;
    }
  }

  // Spatial bucket for snapping new vertices onto existing vertices (for seamless connectivity!)
  const bucketSize = Math.max(1, cellSize);
  const buckets = new Map<string, number[]>();
  const addBucket = (vi: number) => {
    const v = vertices[vi];
    const bx = Math.floor(v.x / bucketSize);
    const by = Math.floor(v.y / bucketSize);
    const key = `${bx}_${by}`;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(vi);
  };
  for (let i = 0; i < vertices.length; i++) addBucket(i);

  const findOrAddVertex = (x: number, y: number): number => {
    const bx = Math.floor(x / bucketSize);
    const by = Math.floor(y / bucketSize);
    let bestIdx = -1;
    let bestD2 = snapTolSq;
    let nearestZ = opts.baseHeight ?? 0;
    let nearestZDist = Infinity;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = buckets.get(`${bx + dx}_${by + dy}`);
        if (!list) continue;
        for (const vi of list) {
          const v = vertices[vi];
          const d2 = (v.x - x) * (v.x - x) + (v.y - y) * (v.y - y);
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = vi;
          }
          if (d2 < nearestZDist) {
            nearestZDist = d2;
            nearestZ = v.z;
          }
        }
      }
    }
    if (bestIdx !== -1) return bestIdx;

    const z = opts.heightLookup ? opts.heightLookup(x, y) : nearestZ;
    const ni = vertices.length;
    vertices.push({ x, y, z });
    addBucket(ni);
    return ni;
  };

  // Track existing face centers to avoid duplicating already-covered cells
  const existingCentroids = mesh.faces.map((f) => faceCentroid(mesh, f));
  const alignedMinX = Math.floor(bounds.minX / cellSize) * cellSize;
  const alignedMinY = Math.floor(bounds.minY / cellSize) * cellSize;
  const alignedMaxX = Math.ceil(bounds.maxX / cellSize) * cellSize;
  const alignedMaxY = Math.ceil(bounds.maxY / cellSize) * cellSize;
  const cols = Math.max(1, Math.round((alignedMaxX - alignedMinX) / cellSize));
  const rows = Math.max(1, Math.round((alignedMaxY - alignedMinY) / cellSize));

  let added = 0;
  for (let r = 0; r < rows; r++) {
    const y0 = alignedMinY + r * cellSize;
    const y1 = y0 + cellSize;
    for (let c = 0; c < cols; c++) {
      const x0 = alignedMinX + c * cellSize;
      const x1 = x0 + cellSize;
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;

      if (!pointInAnyZone(cx, cy, opts.zones)) continue;

      // Skip if an existing face already covers (cx, cy)
      const alreadyCovered = mesh.faces.some(
        (f, idx) =>
          Math.abs(existingCentroids[idx].x - cx) < cellSize * 3 &&
          Math.abs(existingCentroids[idx].y - cy) < cellSize * 3 &&
          pointInFaceXY(mesh, f, cx, cy)
      );
      if (alreadyCovered) continue;

      const v0 = findOrAddVertex(x0, y0);
      const v1 = findOrAddVertex(x1, y0);
      const v2 = findOrAddVertex(x1, y1);
      const v3 = findOrAddVertex(x0, y1);
      const unique = new Set([v0, v1, v2, v3]);
      if (unique.size < 3) continue;

      faces.push({
        verts: unique.size === 4 ? [v0, v1, v2, v3] : [...unique],
        faceGroupId: groupId,
      });
      added++;
    }
  }

  return {
    mesh: rebuildTopology(vertices, faces, mesh.tail, mesh.magic),
    removedFaces: 0,
    addedFaces: added,
    modifiedFaces: modified,
  };
}

function locateFaceForPoint(
  mesh: NavMeshData,
  centroids: NavVertex[],
  pt: { x: number; y: number; z?: number },
  maxSnapDist: number,
  excludedGroups?: Set<number>
): { faceIndex: number; snappedDistance: number } | null {
  let bestExact = -1;
  let bestExactZDiff = Infinity;
  let bestNear = -1;
  let bestNearDist = maxSnapDist;

  for (let i = 0; i < mesh.faces.length; i++) {
    const f = mesh.faces[i];
    if (excludedGroups && excludedGroups.has(f.faceGroupId)) continue;
    const c = centroids[i];
    const dxy = Math.hypot(c.x - pt.x, c.y - pt.y);

    if (dxy < 30 && pointInFaceXY(mesh, f, pt.x, pt.y)) {
      const zDiff = pt.z !== undefined ? Math.abs(c.z - pt.z) : 0;
      if (zDiff < bestExactZDiff) {
        bestExactZDiff = zDiff;
        bestExact = i;
      }
    } else if (dxy < bestNearDist) {
      bestNearDist = dxy;
      bestNear = i;
    }
  }

  if (bestExact !== -1) return { faceIndex: bestExact, snappedDistance: 0 };
  if (bestNear !== -1) return { faceIndex: bestNear, snappedDistance: Math.round(bestNearDist * 1000) / 1000 };
  return null;
}

export function checkNavMeshPathOffline(
  mesh: NavMeshData,
  from: { x: number; y: number; z?: number },
  to: { x: number; y: number; z?: number },
  opts?: { maxSnapDistance?: number; excludedFaceGroups?: number[]; label?: string }
) {
  const maxSnap = opts?.maxSnapDistance ?? 3.5;
  const excluded = opts?.excludedFaceGroups ? new Set(opts.excludedFaceGroups) : undefined;
  const centroids = mesh.faces.map((f) => faceCentroid(mesh, f));
  const straightDist = Math.round(Math.hypot(to.x - from.x, to.y - from.y) * 1000) / 1000;

  const startLoc = locateFaceForPoint(mesh, centroids, from, maxSnap, excluded);
  const endLoc = locateFaceForPoint(mesh, centroids, to, maxSnap, excluded);

  if (!startLoc || !endLoc) {
    return {
      name: opts?.label,
      reachable: false,
      source: "navmesh_bin_file",
      from,
      to,
      fromOnNavMesh: Boolean(startLoc),
      toOnNavMesh: Boolean(endLoc),
      straightLineDistance: straightDist,
      reason:
        !startLoc && !endLoc
          ? "起点和终点均不在寻路网格可通行面上。"
          : !startLoc
            ? "起点不在寻路网格可通行面上（可能位于不可通行区或超出边界）。"
            : "终点不在寻路网格可通行面上（可能位于不可通行区或超出边界）。",
    };
  }

  const { adj, islandOfFace } = buildAdjacencyAndIslands(mesh);
  const sFace = startLoc.faceIndex;
  const eFace = endLoc.faceIndex;
  const sameIsland = islandOfFace[sFace] === islandOfFace[eFace];

  if (!sameIsland) {
    return {
      name: opts?.label,
      reachable: false,
      source: "navmesh_bin_file",
      from,
      to,
      startFace: { index: sFace, groupId: mesh.faces[sFace].faceGroupId, islandId: islandOfFace[sFace] },
      endFace: { index: eFace, groupId: mesh.faces[eFace].faceGroupId, islandId: islandOfFace[eFace] },
      sameIsland: false,
      straightLineDistance: straightDist,
      reason: "起点和终点位于两个彼此断开的寻路网格孤岛上，无法连通。",
    };
  }

  // A* over face adjacency graph (respecting excludedFaceGroups)
  const nf = mesh.faces.length;
  const gScore = new Float64Array(nf).fill(Infinity);
  const cameFrom = new Int32Array(nf).fill(-1);
  const closed = new Uint8Array(nf);
  gScore[sFace] = 0;

  // Binary min-heap for fast A* even on 60,000+ face city maps!
  const heapFace: number[] = [sFace];
  const heapF: number[] = [Math.hypot(centroids[eFace].x - centroids[sFace].x, centroids[eFace].y - centroids[sFace].y)];

  const heapPush = (fi: number, fVal: number) => {
    let idx = heapFace.length;
    heapFace.push(fi);
    heapF.push(fVal);
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (heapF[parent] <= heapF[idx]) break;
      [heapFace[parent], heapFace[idx]] = [heapFace[idx], heapFace[parent]];
      [heapF[parent], heapF[idx]] = [heapF[idx], heapF[parent]];
      idx = parent;
    }
  };

  const heapPop = (): number => {
    const top = heapFace[0];
    const lastFace = heapFace.pop()!;
    const lastF = heapF.pop()!;
    if (heapFace.length > 0) {
      heapFace[0] = lastFace;
      heapF[0] = lastF;
      let idx = 0;
      const len = heapFace.length;
      while (true) {
        const l = idx * 2 + 1;
        const r = idx * 2 + 2;
        let smallest = idx;
        if (l < len && heapF[l] < heapF[smallest]) smallest = l;
        if (r < len && heapF[r] < heapF[smallest]) smallest = r;
        if (smallest === idx) break;
        [heapFace[idx], heapFace[smallest]] = [heapFace[smallest], heapFace[idx]];
        [heapF[idx], heapF[smallest]] = [heapF[smallest], heapF[idx]];
        idx = smallest;
      }
    }
    return top;
  };

  let reached = false;
  while (heapFace.length > 0) {
    const cur = heapPop();
    if (cur === eFace) {
      reached = true;
      break;
    }
    if (closed[cur]) continue;
    closed[cur] = 1;

    const cc = centroids[cur];
    for (const nb of adj[cur]) {
      if (closed[nb]) continue;
      if (excluded && excluded.has(mesh.faces[nb].faceGroupId)) continue;
      const nc = centroids[nb];
      const step = Math.hypot(nc.x - cc.x, nc.y - cc.y, nc.z - cc.z);
      const tentG = gScore[cur] + step;
      if (tentG < gScore[nb]) {
        cameFrom[nb] = cur;
        gScore[nb] = tentG;
        const h = Math.hypot(centroids[eFace].x - nc.x, centroids[eFace].y - nc.y);
        heapPush(nb, tentG + h);
      }
    }
  }

  if (!reached) {
    return {
      name: opts?.label,
      reachable: false,
      source: "navmesh_bin_file",
      from,
      to,
      startFace: { index: sFace, groupId: mesh.faces[sFace].faceGroupId, islandId: islandOfFace[sFace] },
      endFace: { index: eFace, groupId: mesh.faces[eFace].faceGroupId, islandId: islandOfFace[eFace] },
      sameIsland,
      straightLineDistance: straightDist,
      reason: "路径被禁用的 faceGroup 阻断，两点无法连通。",
    };
  }

  // Reconstruct path waypoints (sampled down if huge so JSON stays clean)
  const faceChain: number[] = [];
  for (let cur = eFace; cur !== -1; cur = cameFrom[cur]) {
    faceChain.push(cur);
  }
  faceChain.reverse();

  const rawPts = [
    { x: Math.round(from.x * 1000) / 1000, y: Math.round(from.y * 1000) / 1000, z: Math.round(centroids[sFace].z * 1000) / 1000 },
    ...faceChain.map((fi) => ({
      x: Math.round(centroids[fi].x * 1000) / 1000,
      y: Math.round(centroids[fi].y * 1000) / 1000,
      z: Math.round(centroids[fi].z * 1000) / 1000,
    })),
    { x: Math.round(to.x * 1000) / 1000, y: Math.round(to.y * 1000) / 1000, z: Math.round(centroids[eFace].z * 1000) / 1000 },
  ];

  let totalDist = 0;
  for (let i = 1; i < rawPts.length; i++) {
    totalDist += Math.hypot(rawPts[i].x - rawPts[i - 1].x, rawPts[i].y - rawPts[i - 1].y, rawPts[i].z - rawPts[i - 1].z);
  }

  // Downsample waypoints if > 60 so tool response stays crisp
  const maxWaypoints = 60;
  let waypoints = rawPts;
  if (rawPts.length > maxWaypoints) {
    waypoints = [];
    const step = (rawPts.length - 1) / (maxWaypoints - 1);
    for (let i = 0; i < maxWaypoints; i++) {
      waypoints.push(rawPts[Math.round(i * step)]);
    }
  }

  return {
    name: opts?.label,
    reachable: true,
    source: "navmesh_bin_file",
    from,
    to,
    startFace: { index: sFace, groupId: mesh.faces[sFace].faceGroupId, islandId: islandOfFace[sFace], snappedDistance: startLoc.snappedDistance },
    endFace: { index: eFace, groupId: mesh.faces[eFace].faceGroupId, islandId: islandOfFace[eFace], snappedDistance: endLoc.snappedDistance },
    sameIsland: true,
    straightLineDistance: straightDist,
    pathDistance: Math.round(totalDist * 1000) / 1000,
    traversedFaceCount: faceChain.length,
    waypointCount: waypoints.length,
    waypoints,
    reason: "两点在已保存的 navmesh.bin 寻路网格上完全连通。",
  };
}
