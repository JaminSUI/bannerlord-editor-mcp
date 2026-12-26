#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, shouldRegisterTool } from "./config.js";
import { BridgeClient } from "./bridge-client.js";
import { registerWorkspaceTools } from "./tools/workspace-tools.js";
import { registerBridgeTools } from "./tools/bridge-tools.js";
import { registerXSceneTools } from "./tools/xscene-tools.js";
import { registerAdvancedTools } from "./tools/advanced-tools.js";

const config = loadConfig();
const bridge = new BridgeClient(config);

const server = new McpServer(
  {
    name: "bannerlord-editor-mcp",
    version: "1.1.0",
  },
  {
    instructions: [
      "你是《骑马与砍杀2：霸主》(Mount & Blade II: Bannerlord v1.4.8 / v1.5.x) 场景与 Mod 编辑器 MCP 助手。",
      `当前工具裁剪模式 EDITOR_MCP_MODE='${config.toolMode}'（支持 lean | offline | full）。`,
      "使用前建议先调用 editor_status（offline 模式下可直接调用 list_modules / list_scenes / xscene_* / navmesh_*）：",
      "- 场景管理：live_open_scene / live_reload_scene / live_save_scene 可直接开关、重载和保存场景。",
      "- 模型导入/重导：asset_import_fbx 可将 FBX 导入/更新到目标模块 AssetSources，触发 CheckResourceModifications 并校验 .tpac 与 Mesh 加载结果。",
      "- 寻路网格 (NavMesh)：navmesh_generate 生成并保存原生 RNM1/NMG9 navmesh.bin；navmesh_mark_area 支持 NMG7/NMG8/NMG9 原版本无损区域标记与格式保护锁；navmesh_check_path 检查两点（或批量路线）通不通。",
      "- 后台镜头截图：live_camera_screenshot 默认 mode='offscreen'，在后台 GPU 离屏渲染指定镜头角度并直接回传截图，不占用户屏幕。",
      "- 读编辑器报错：editor_get_errors 读取实时 C# 异常/警告与 rgl_log 原生日志（自动去噪）；live_check_scene_problems 触发当前场景资源与问题体检。",
      "- 实体与场景编辑：在线用 live_* 工具，离线或大批量修改用 xscene_* 工具（自动备份、无损保留地形）。",
    ].join("\n"),
  }
);

const origTool = server.tool.bind(server);
const filteredServer = new Proxy(server, {
  get(target, prop, receiver) {
    if (prop === "tool") {
      return (name: string, ...rest: unknown[]) => {
        if (!shouldRegisterTool(config.toolMode, name)) {
          return undefined;
        }
        return (origTool as (...args: unknown[]) => unknown)(name, ...rest);
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});

registerWorkspaceTools(filteredServer, config, bridge);
registerBridgeTools(filteredServer, bridge);
registerXSceneTools(filteredServer, config);
registerAdvancedTools(filteredServer, config, bridge);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("bannerlord-editor-mcp fatal error:", err);
  process.exit(1);
});
