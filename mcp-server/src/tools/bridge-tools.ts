import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BridgeClient } from "../bridge-client.js";

const Vec3Schema = z.object({
  x: z.number().optional(),
  y: z.number().optional(),
  z: z.number().optional(),
});

const ScaleSchema = z.union([z.number(), Vec3Schema]);

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function registerBridgeTools(server: McpServer, bridge: BridgeClient) {
  server.tool(
    "live_get_scene_info",
    "[实时编辑器] 获取 Bannerlord Modding Kit 中当前打开场景的详细信息（名称、路径、实体数、地形高度范围、大气时间、升级等级、相机位姿）。",
    {},
    async () => jsonResult(await bridge.post("/scene/info", {}))
  );

  server.tool(
    "live_list_entities",
    "[实时编辑器] 列出或搜索当前打开场景中的实体（支持按名称、Tag、Prefab、脚本名、父实体、当前选中项过滤，返回 guid/pointer 供后续精确编辑）。",
    {
      nameContains: z.string().optional().describe("实体名称关键字（不区分大小写）"),
      tag: z.string().optional().describe("按实体 Tag 精确过滤"),
      prefabContains: z.string().optional().describe("按 Prefab 名称关键字过滤"),
      scriptName: z.string().optional().describe("按挂载的脚本组件名过滤"),
      parentId: z.string().optional().describe("仅列出指定父实体（guid 或 0x pointer）的直接子实体"),
      parentName: z.string().optional().describe("仅列出指定父实体名称的直接子实体"),
      onlySelected: z.boolean().optional().default(false).describe("仅返回编辑器中当前选中的实体"),
      includeDescendants: z.boolean().optional().default(true).describe("是否递归搜索所有后代实体，默认 true"),
      treeDepth: z.number().int().min(0).max(6).optional().default(0).describe("附带展开多少层子实体树（0 表示仅自身）"),
      offset: z.number().int().min(0).optional().default(0),
      limit: z.number().int().min(1).max(500).optional().default(100),
    },
    async (args) => jsonResult(await bridge.post("/scene/entities", args))
  );

  server.tool(
    "live_get_entity",
    "[实时编辑器] 查看单个实体的完整详情：全局/局部坐标、欧拉角（弧度与角度）、缩放、包围盒、MetaMesh、Tag、子实体以及所有脚本组件及其可编辑变量。",
    {
      entityId: z.string().optional().describe("实体标识（guid 或 0x 开头的 pointer，来自 live_list_entities）"),
      name: z.string().optional().describe("实体名称（若未提供 entityId 时按名称查找）"),
      childDepth: z.number().int().min(0).max(4).optional().default(1).describe("展开子实体层级，默认 1"),
    },
    async (args) => jsonResult(await bridge.post("/scene/entity/get", args))
  );

  server.tool(
    "live_create_entity",
    "[实时编辑器] 在当前打开的场景中创建实体：可实例化 Prefab、克隆现有实体或创建空实体/挂载 MetaMesh；支持设置坐标/旋转（角度或弧度）/缩放、自动贴地、挂载父节点、添加 Tag 和脚本。",
    {
      prefabName: z.string().optional().describe("要实例化的 Prefab 名称（可先用 search_prefabs 查找）"),
      cloneFromId: z.string().optional().describe("克隆源实体的 entityId（guid 或 pointer）"),
      cloneFromName: z.string().optional().describe("克隆源实体的名称"),
      name: z.string().optional().describe("新实体名称"),
      metaMeshName: z.string().optional().describe("附加的 MetaMesh 名称"),
      parentId: z.string().optional().describe("挂到指定父实体下（guid 或 pointer）"),
      parentName: z.string().optional().describe("挂到指定名称的父实体下"),
      autoLocalizeFrame: z.boolean().optional().default(true).describe("挂载到父实体时是否保持世界位姿"),
      position: Vec3Schema.optional().describe("世界坐标 {x, y, z}"),
      rotationEuler: Vec3Schema.optional().describe("欧拉角（弧度）{x, y, z}"),
      rotationDegrees: Vec3Schema.optional().describe("欧拉角（角度，例如 {z: 90} 表示绕 Z 轴旋转 90°）"),
      scale: ScaleSchema.optional().describe("缩放：单个数字（统一缩放）或 {x, y, z}"),
      snapToGround: z.boolean().optional().default(false).describe("是否自动将 Z 坐标贴合地面/地形高度"),
      groundOffset: z.number().optional().default(0).describe("snapToGround 启用时的额外高度偏移"),
      tags: z.array(z.string()).optional().describe("初始添加的 Tag 列表"),
      scripts: z.array(z.string()).optional().describe("初始添加的 ScriptComponent 类名列表"),
      selectAfterCreate: z.boolean().optional().default(false).describe("创建后在编辑器中选中该实体"),
      zoomToEntity: z.boolean().optional().default(false).describe("创建后自动将编辑器视角聚焦到该实体"),
    },
    async (args) => jsonResult(await bridge.post("/scene/entity/create", args))
  );

  server.tool(
    "live_update_entity",
    "[实时编辑器] 修改现有实体的名称、可见性、父子层级、位置（绝对/相对偏移）、旋转（弧度/角度）、缩放或一键贴地，并同步刷新编辑器 Gizmo 与场景树。",
    {
      entityId: z.string().optional().describe("实体标识（guid 或 0x pointer）"),
      name: z.string().optional().describe("按名称查找目标实体"),
      newName: z.string().optional().describe("重命名实体"),
      visible: z.boolean().optional().describe("设置可见性"),
      space: z.enum(["global", "local"]).optional().default("global").describe("变换坐标系：global（默认）或 local"),
      position: Vec3Schema.optional().describe("新坐标 {x, y, z}"),
      deltaPosition: Vec3Schema.optional().describe("相对当前位置的偏移量 {x, y, z}"),
      rotationEuler: Vec3Schema.optional().describe("新欧拉角（弧度）{x, y, z}"),
      rotationDegrees: Vec3Schema.optional().describe("新欧拉角（角度）{x, y, z}"),
      scale: ScaleSchema.optional().describe("新缩放：单个数字或 {x, y, z}"),
      snapToGround: z.boolean().optional().default(false).describe("是否自动贴合地面/地形高度"),
      groundOffset: z.number().optional().default(0),
      parentId: z.string().optional().describe("更改父实体（guid 或 pointer）"),
      parentName: z.string().optional().describe("更改父实体（按名称）"),
      detachParent: z.boolean().optional().describe("设为 true 可将实体从父节点脱离回场景根节点"),
      autoLocalizeFrame: z.boolean().optional().default(true),
    },
    async (args) => jsonResult(await bridge.post("/scene/entity/update", args))
  );

  server.tool(
    "live_delete_entity",
    "[实时编辑器] 从当前打开的场景中删除指定实体（及其子实体），并刷新编辑器场景树。",
    {
      entityId: z.string().optional().describe("实体标识（guid 或 0x pointer）"),
      name: z.string().optional().describe("按名称查找并删除实体"),
    },
    async (args) => jsonResult(await bridge.post("/scene/entity/delete", args))
  );

  server.tool(
    "live_edit_entity_tags",
    "[实时编辑器] 为实体的 Tag 列表执行新增 (add)、删除 (remove) 或整体替换 (set)。",
    {
      entityId: z.string().optional().describe("实体标识（guid 或 0x pointer）"),
      name: z.string().optional().describe("按名称查找实体"),
      add: z.array(z.string()).optional().describe("要新增的 Tag"),
      remove: z.array(z.string()).optional().describe("要移除的 Tag"),
      set: z.array(z.string()).optional().describe("整体替换为该 Tag 列表"),
    },
    async (args) => jsonResult(await bridge.post("/scene/entity/tags", args))
  );

  server.tool(
    "live_manage_entity_script",
    "[实时编辑器] 管理实体上的脚本组件：添加脚本 (add)、移除脚本 (remove) 或修改脚本字段变量 (set_variable，自动触发 OnEditorVariableChanged，并支持原生 C++ 脚本变量)。",
    {
      action: z.enum(["add", "remove", "set_variable"]).describe("操作类型"),
      entityId: z.string().optional().describe("实体标识（guid 或 0x pointer）"),
      name: z.string().optional().describe("按名称查找实体"),
      scriptName: z.string().describe("脚本类名，例如 SpawnPointDebugView 或自定义 ScriptComponentBehavior"),
      fieldName: z.string().optional().describe("action=set_variable 时的字段名"),
      value: z.unknown().optional().describe("action=set_variable 时要写入的新值（string/number/boolean/Vec3对象）"),
      nativeScript: z.boolean().optional().default(false).describe("若是引擎内置原生 C++ 脚本（如 ReflectionCapturer）设为 true"),
      fieldType: z
        .enum(["string", "bool", "int", "float", "double", "vec3", "enum"])
        .optional()
        .describe("nativeScript=true 时指定字段类型"),
      callScriptCallbacks: z.boolean().optional().default(true).describe("action=add 时是否立即触发脚本回调"),
    },
    async ({ action, ...rest }) => {
      const endpoint =
        action === "add"
          ? "/scene/entity/script/add"
          : action === "remove"
            ? "/scene/entity/script/remove"
            : "/scene/entity/script/set_variable";
      return jsonResult(await bridge.post(endpoint, rest));
    }
  );

  server.tool(
    "live_select_and_focus",
    "[实时编辑器] 在编辑器视口中选中/取消选中实体，或将编辑器相机快速聚焦到指定实体、坐标或相对偏移位置。",
    {
      entityId: z.string().optional().describe("实体标识（guid 或 0x pointer）"),
      name: z.string().optional().describe("实体名称"),
      select: z.boolean().optional().describe("是否选中（true）或取消选中（false）实体"),
      zoom: z.boolean().optional().default(true).describe("是否将编辑器镜头拉近聚焦到目标，默认 true"),
      position: Vec3Schema.optional().describe("直接聚焦到某个世界坐标 {x, y, z}"),
      delta: Vec3Schema.optional().describe("让编辑器相机平滑移动一个相对偏移量 {x, y, z}"),
    },
    async (args) => {
      if (args.select !== undefined && (args.entityId || args.name)) {
        return jsonResult(await bridge.post("/scene/entity/select", args));
      }
      return jsonResult(await bridge.post("/scene/camera/focus", args));
    }
  );

  server.tool(
    "live_get_terrain_height",
    "[实时编辑器] 查询当前场景指定平面坐标 (x, y) 处的地形高度、物理地面高度及法线向量，方便精准摆放建筑与道具。",
    {
      x: z.number(),
      y: z.number(),
      includeEntities: z.boolean().optional().default(true).describe("是否同时计算碰撞实体表面高度"),
    },
    async (args) => jsonResult(await bridge.post("/scene/terrain/height", args))
  );

  server.tool(
    "live_set_environment",
    "[实时编辑器] 实时调整当前场景的时间 (timeOfDay 0-24)、大气预设名称 (atmosphereName) 或冬季系数 (winterTimeFactor)。",
    {
      timeOfDay: z.number().min(0).max(24).optional().describe("一天中的小时数 (0~24)"),
      atmosphereName: z.string().optional().describe("大气预设名，如 editor_default"),
      winterTimeFactor: z.number().min(0).max(1).optional().describe("冬季积雪系数 (0~1)"),
    },
    async (args) => jsonResult(await bridge.post("/scene/environment", args))
  );

  server.tool(
    "live_query_prefabs",
    "[实时编辑器] 调用引擎 API 实时校验某个 Prefab 是否已加载 (PrefabExists)，或按 Tag 枚举所有已加载的 Prefab。",
    {
      prefabName: z.string().optional().describe("校验是否存在的 Prefab 名称"),
      tag: z.string().optional().describe("查询包含该 Tag 的所有 Prefab"),
    },
    async (args) => jsonResult(await bridge.post("/scene/prefabs/query", args))
  );
}
