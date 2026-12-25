import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { resolveSceneFilePath } from "../config.js";
import {
  createEntityInDoc,
  deleteEntityInDoc,
  getXSceneEntity,
  getXSceneInfo,
  listXSceneEntities,
  loadXSceneDocument,
  saveXSceneDocument,
  updateEntityInDoc,
} from "../xml/xscene.js";

const Vec3Schema = z.object({
  x: z.number().optional(),
  y: z.number().optional(),
  z: z.number().optional(),
});

const ScaleSchema = z.union([z.number(), Vec3Schema]);

const SceneLocatorShape = {
  scenePath: z.string().optional().describe("scene.xscene 绝对路径（或包含 scene.xscene 的场景目录路径）"),
  moduleId: z.string().optional().describe("模块名（与 sceneName 配合定位，例如 GuiyiStreets）"),
  sceneName: z.string().optional().describe("场景目录名（与 moduleId 配合定位，例如 Shazhou_848_R12）"),
};

const ScriptDefSchema = z.object({
  name: z.string(),
  variables: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
});

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function registerXSceneTools(server: McpServer, config: AppConfig) {
  server.tool(
    "xscene_get_info",
    "[离线场景文件] 解析 scene.xscene 的概览信息：场景名、文件体积与稳定性预警、边界、层级 (levels)、环境参数、总实体数以及高频 Prefab/Tag 统计。",
    SceneLocatorShape,
    async (args) => {
      const filePath = resolveSceneFilePath(config, args);
      return jsonResult(getXSceneInfo(filePath));
    }
  );

  server.tool(
    "xscene_list_entities",
    "[离线场景文件] 检索 scene.xscene 中的 <game_entity> 实体，支持按名称、Prefab、Tag、脚本名、MetaMesh、父路径过滤，并返回稳定的 entityPath（如 '12' 或 '12/0'）供精确修改。",
    {
      ...SceneLocatorShape,
      parentPath: z.string().optional().describe("仅列出指定父实体 entityPath 下的子实体"),
      nameContains: z.string().optional(),
      prefabContains: z.string().optional(),
      tag: z.string().optional(),
      scriptName: z.string().optional(),
      metaMeshContains: z.string().optional(),
      includeDescendants: z.boolean().optional().default(true),
      treeDepth: z.number().int().min(0).max(5).optional().default(0),
      offset: z.number().int().min(0).optional().default(0),
      limit: z.number().int().min(1).max(500).optional().default(100),
    },
    async ({ scenePath, moduleId, sceneName, ...filters }) => {
      const filePath = resolveSceneFilePath(config, { scenePath, moduleId, sceneName });
      return jsonResult(listXSceneEntities(filePath, filters));
    }
  );

  server.tool(
    "xscene_get_entity",
    "[离线场景文件] 读取 scene.xscene 中单个实体的完整属性、变换（弧度与角度）、Tag、MetaMesh、可见性掩码、所有脚本及其 <variable> 变量。",
    {
      ...SceneLocatorShape,
      entityPath: z.string().optional().describe("实体的路径索引（来自 xscene_list_entities，如 '5' 或 '5/1'）"),
      matchName: z.string().optional().describe("按实体 name 属性精确查找（若未提供 entityPath）"),
      childDepth: z.number().int().min(0).max(4).optional().default(1),
    },
    async ({ scenePath, moduleId, sceneName, entityPath, matchName, childDepth }) => {
      const filePath = resolveSceneFilePath(config, { scenePath, moduleId, sceneName });
      return jsonResult(getXSceneEntity(filePath, { entityPath, matchName, childDepth }));
    }
  );

  server.tool(
    "xscene_create_entity",
    "[离线场景文件] 向 scene.xscene 添加新的 <game_entity>（Prefab 实例、Mesh 实体或空容器），无损保留其余节点与地形，写入前自动备份。",
    {
      ...SceneLocatorShape,
      parentPath: z.string().optional().describe("可选，挂载到某个父实体的 <children> 下"),
      name: z.string().optional().describe("实体名称"),
      prefab: z.string().optional().describe("Prefab 名称（设置后会生成 prefab='...' 属性）"),
      oldPrefabName: z.string().optional().describe("无 prefab 时的 old_prefab_name（默认 '__empty_object'）"),
      mobility: z.string().optional().describe("可选 mobility 属性，例如 '1'"),
      position: Vec3Schema.optional().describe("坐标 {x, y, z}"),
      rotationEuler: Vec3Schema.optional().describe("欧拉角（弧度）{x, y, z}"),
      rotationDegrees: Vec3Schema.optional().describe("欧拉角（角度）{x, y, z}，会自动转换为弧度写入"),
      scale: ScaleSchema.optional().describe("缩放：单个数字或 {x, y, z}"),
      tags: z.array(z.string()).optional(),
      metaMeshes: z.array(z.string()).optional().describe("要添加的 <meta_mesh_component> 名称列表"),
      scripts: z.array(ScriptDefSchema).optional().describe("脚本及初始变量列表"),
    },
    async ({ scenePath, moduleId, sceneName, ...spec }) => {
      const filePath = resolveSceneFilePath(config, { scenePath, moduleId, sceneName });
      const { doc } = loadXSceneDocument(filePath);
      const created = createEntityInDoc(doc, spec);
      const saved = saveXSceneDocument(config, filePath, doc);
      return jsonResult({ created, saved });
    }
  );

  server.tool(
    "xscene_update_entity",
    "[离线场景文件] 精确修改 scene.xscene 中指定实体的名称、Prefab、坐标/相对偏移、旋转（弧度或角度）、缩放、Tag、MetaMesh 以及脚本和脚本变量，自动备份并无损保存。",
    {
      ...SceneLocatorShape,
      entityPath: z.string().optional().describe("目标实体 entityPath（优先使用，最精确）"),
      matchName: z.string().optional().describe("按实体名称匹配（未提供 entityPath 时使用）"),
      newName: z.string().optional(),
      prefab: z.string().optional(),
      oldPrefabName: z.string().optional(),
      mobility: z.string().optional(),
      position: Vec3Schema.optional(),
      deltaPosition: Vec3Schema.optional(),
      rotationEuler: Vec3Schema.optional(),
      rotationDegrees: Vec3Schema.optional(),
      scale: ScaleSchema.optional(),
      tags: z
        .object({
          set: z.array(z.string()).optional(),
          add: z.array(z.string()).optional(),
          remove: z.array(z.string()).optional(),
        })
        .optional(),
      metaMeshes: z
        .object({
          set: z.array(z.string()).optional(),
          add: z.array(z.string()).optional(),
          remove: z.array(z.string()).optional(),
        })
        .optional(),
      scripts: z
        .object({
          add: z.array(ScriptDefSchema).optional(),
          remove: z.array(z.string()).optional(),
          setVariables: z
            .array(
              z.object({
                scriptName: z.string(),
                fieldName: z.string(),
                value: z.union([z.string(), z.number(), z.boolean()]),
              })
            )
            .optional(),
          removeVariables: z
            .array(
              z.object({
                scriptName: z.string(),
                fieldName: z.string(),
              })
            )
            .optional(),
        })
        .optional(),
    },
    async ({ scenePath, moduleId, sceneName, ...spec }) => {
      const filePath = resolveSceneFilePath(config, { scenePath, moduleId, sceneName });
      const { doc } = loadXSceneDocument(filePath);
      const updated = updateEntityInDoc(doc, spec);
      const saved = saveXSceneDocument(config, filePath, doc);
      return jsonResult({ updated, saved });
    }
  );

  server.tool(
    "xscene_delete_entity",
    "[离线场景文件] 从 scene.xscene 中删除指定实体（写入前自动备份）。",
    {
      ...SceneLocatorShape,
      entityPath: z.string().optional().describe("目标实体 entityPath"),
      matchName: z.string().optional().describe("按实体名称删除（未提供 entityPath 时使用）"),
    },
    async ({ scenePath, moduleId, sceneName, entityPath, matchName }) => {
      const filePath = resolveSceneFilePath(config, { scenePath, moduleId, sceneName });
      const { doc } = loadXSceneDocument(filePath);
      const result = deleteEntityInDoc(doc, { entityPath, matchName });
      const saved = saveXSceneDocument(config, filePath, doc);
      return jsonResult({ ...result, saved });
    }
  );

  server.tool(
    "xscene_batch_edit",
    "[离线场景文件] 在一次原子解析、单次备份、单次保存中批量执行多个 create / update / delete 操作（适合批量摆放建筑/灯笼/街道道具或批量平移旋转，速度极快）。注意：若有多个 delete，建议按 entityPath 从大索引到小索引排列。",
    {
      ...SceneLocatorShape,
      operations: z
        .array(
          z.discriminatedUnion("op", [
            z.object({
              op: z.literal("create"),
              parentPath: z.string().optional(),
              name: z.string().optional(),
              prefab: z.string().optional(),
              oldPrefabName: z.string().optional(),
              mobility: z.string().optional(),
              position: Vec3Schema.optional(),
              rotationEuler: Vec3Schema.optional(),
              rotationDegrees: Vec3Schema.optional(),
              scale: ScaleSchema.optional(),
              tags: z.array(z.string()).optional(),
              metaMeshes: z.array(z.string()).optional(),
              scripts: z.array(ScriptDefSchema).optional(),
            }),
            z.object({
              op: z.literal("update"),
              entityPath: z.string().optional(),
              matchName: z.string().optional(),
              newName: z.string().optional(),
              prefab: z.string().optional(),
              oldPrefabName: z.string().optional(),
              mobility: z.string().optional(),
              position: Vec3Schema.optional(),
              deltaPosition: Vec3Schema.optional(),
              rotationEuler: Vec3Schema.optional(),
              rotationDegrees: Vec3Schema.optional(),
              scale: ScaleSchema.optional(),
              tags: z
                .object({
                  set: z.array(z.string()).optional(),
                  add: z.array(z.string()).optional(),
                  remove: z.array(z.string()).optional(),
                })
                .optional(),
              metaMeshes: z
                .object({
                  set: z.array(z.string()).optional(),
                  add: z.array(z.string()).optional(),
                  remove: z.array(z.string()).optional(),
                })
                .optional(),
              scripts: z
                .object({
                  add: z.array(ScriptDefSchema).optional(),
                  remove: z.array(z.string()).optional(),
                  setVariables: z
                    .array(
                      z.object({
                        scriptName: z.string(),
                        fieldName: z.string(),
                        value: z.union([z.string(), z.number(), z.boolean()]),
                      })
                    )
                    .optional(),
                  removeVariables: z
                    .array(
                      z.object({
                        scriptName: z.string(),
                        fieldName: z.string(),
                      })
                    )
                    .optional(),
                })
                .optional(),
            }),
            z.object({
              op: z.literal("delete"),
              entityPath: z.string().optional(),
              matchName: z.string().optional(),
            }),
          ])
        )
        .min(1)
        .max(200),
    },
    async ({ scenePath, moduleId, sceneName, operations }) => {
      const filePath = resolveSceneFilePath(config, { scenePath, moduleId, sceneName });
      const { doc } = loadXSceneDocument(filePath);
      const results: unknown[] = [];

      for (const item of operations) {
        if (item.op === "create") {
          const { op: _op, ...spec } = item;
          results.push({ op: "create", entity: createEntityInDoc(doc, spec) });
        } else if (item.op === "update") {
          const { op: _op, ...spec } = item;
          results.push({ op: "update", entity: updateEntityInDoc(doc, spec) });
        } else if (item.op === "delete") {
          const { op: _op, ...lookup } = item;
          results.push({ op: "delete", result: deleteEntityInDoc(doc, lookup) });
        }
      }

      const saved = saveXSceneDocument(config, filePath, doc);
      return jsonResult({
        appliedCount: results.length,
        results,
        saved,
      });
    }
  );
}
