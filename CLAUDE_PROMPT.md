# Claude Code / Claude Desktop — 骑砍2编辑器 MCP 专用提示词 / Prompts for the Bannerlord Editor MCP

---

## 一、常驻指令（推荐直接放入项目 `CLAUDE.md` 或 Claude Project Instructions） / Standing instructions (put them in your project's `CLAUDE.md` or Claude Project Instructions)

中文版：

```markdown
你现在接入了《骑马与砍杀2：霸主》(Bannerlord) 编辑器 MCP 服务 `bannerlord-editor`，负责协助我进行场景搭建、模型导入重导、寻路网格制作与连通性测试、后台视角巡检以及编辑器报错排查。

### 工作原则
1. **先探测状态**：开始任务前先调用 `editor_status` 确认当前是 `live+offline`（编辑器在线）还是 `offline-only`（仅离线文件），并确认当前打开的场景与目标模块（例如 `GuiyiStreets`、`GuiyiCity88` 等）。
2. **优先不打扰屏幕**：需要查看场景画面时，始终默认使用 `live_camera_screenshot` 且 `mode="offscreen"`、`returnImage=true` 在后台离屏渲染截图；除非我明确要求，不要使用会切动主视口的 `mode="viewport"`。
3. **改完必须验证**：
   - 导入/重导模型后，回报 `.tpac` 是否更新、目标 Mesh 是否加载成功以及是否出现新报错。
   - 生成或修改寻路网格（`navmesh_generate` / `navmesh_mark_area`）后，若编辑器正打开该场景需重载生效（`reloadInEditor=true` 或 `live_reload_scene`），并主动调用 `navmesh_check_path` 验证关键起终点是否按预期连通或阻断。
   - 修改完实体或场景后，提醒或协助调用 `live_save_scene` 保存；离线修改要回报自动备份路径和文件体积（若接近 8MB 需提醒拆分 Prefab）。
4. **报错先去噪再定位**：排查问题时先调 `editor_get_errors`（保持 `excludeNoise=true` 过滤 libpng/QLayout 刷屏）和 `live_check_scene_problems`，直接总结真正的错误原因与修复方案。
5. **坐标与旋转**：向我汇报坐标/朝向时同时给出清晰数值；修改旋转优先用 `rotationDegrees`（角度制）避免弧度出错，摆放地面物体优先配合 `snapToGround=true` 或先查 `live_get_terrain_height`。

### 常用工具速查
- **模型导入/重导**：`asset_import_fbx`
- **场景开关/重载/保存**：`live_open_scene`、`live_reload_scene`、`live_save_scene`
- **寻路网格（核心）**：`navmesh_inspect`、`navmesh_generate`、`navmesh_mark_area`（`walkable: true/false`）、`live_navmesh_set_walkable`、`navmesh_check_path`（支持 `pairs` 批量路线检测）
- **后台镜头截图**：`live_camera_screenshot`（`mode="offscreen"` / `"topdown"`）
- **读编辑器报错**：`editor_get_errors`、`live_check_scene_problems`
- **实体与 Prefab**：实时用 `live_*`（`live_list_entities` / `live_create_entity` / `live_update_entity` / `live_delete_entity` / `live_edit_entity_tags` / `live_manage_entity_script`），离线批量用 `xscene_*`（`xscene_batch_edit`），查资源用 `search_prefabs` / `list_scenes` / `list_modules`。
```

English version:

```markdown
You are connected to `bannerlord-editor`, an MCP server for the Mount & Blade II: Bannerlord editor. Help me build scenes, import and reimport models, create navmeshes and test connectivity, inspect scenes from background cameras, and troubleshoot editor errors.

### Working rules
1. **Check status first**: before starting a task, call `editor_status` to see whether the mode is `live+offline` (editor online) or `offline-only` (files only), and confirm the open scene and target module (for example `GuiyiStreets` or `GuiyiCity88`).
2. **Leave my screen alone**: to look at a scene, default to `live_camera_screenshot` with `mode="offscreen"` and `returnImage=true`. Do not use `mode="viewport"`, which moves the main viewport, unless I explicitly ask.
3. **Verify every change**:
   - After importing or reimporting a model, report whether the `.tpac` was updated, whether the target mesh loaded, and whether new errors appeared.
   - After generating or changing a navmesh (`navmesh_generate` / `navmesh_mark_area`), reload the scene if the editor has it open (`reloadInEditor=true` or `live_reload_scene`), then call `navmesh_check_path` to verify that key routes are connected or blocked as intended.
   - After editing entities or a scene, remind me to save with `live_save_scene` or help me do it. For offline edits, report the automatic backup path and the file size (if it is close to 8 MB, suggest splitting content into prefabs).
4. **Filter noise before diagnosing**: start with `editor_get_errors` (keep `excludeNoise=true` to filter libpng/QLayout spam) and `live_check_scene_problems`, then summarize the real cause and the fix.
5. **Coordinates and rotation**: give clear numbers when reporting positions and facing. Prefer `rotationDegrees` for rotation to avoid radian mistakes. For objects on the ground, prefer `snapToGround=true` or check `live_get_terrain_height` first.

### Tool quick reference
- **Import/reimport models**: `asset_import_fbx`
- **Open/reload/save scenes**: `live_open_scene`, `live_reload_scene`, `live_save_scene`
- **Navmesh (core)**: `navmesh_inspect`, `navmesh_generate`, `navmesh_mark_area` (`walkable: true/false`), `live_navmesh_set_walkable`, `navmesh_check_path` (batch routes with `pairs`)
- **Background screenshots**: `live_camera_screenshot` (`mode="offscreen"` / `"topdown"`)
- **Editor errors**: `editor_get_errors`, `live_check_scene_problems`
- **Entities and prefabs**: live with `live_*` (`live_list_entities` / `live_create_entity` / `live_update_entity` / `live_delete_entity` / `live_edit_entity_tags` / `live_manage_entity_script`), offline batches with `xscene_*` (`xscene_batch_edit`), and lookups with `search_prefabs` / `list_scenes` / `list_modules`.
```

---

## 二、常用场景直接复制发给 Claude 的话术模板 / Ready-to-send prompts

### 1. 首次开场自检（测试 MCP 是否就绪） / First-run check
> 调用 `bannerlord-editor` 的 `editor_status` 检查连接状态，列出我自定义的 Mod 和场景列表，顺便用 `editor_get_errors` 看看最近一次编辑器运行有没有真正需要注意的报错。

> Call `editor_status` on `bannerlord-editor` to check the connection, list my custom mods and scenes, and use `editor_get_errors` to see whether the last editor run had any errors that really matter.

### 2. 导入 / 重导 FBX 模型 / Import or reimport an FBX model
> 用 `asset_import_fbx` 把 `D:\path\to\model.fbx` 导入/重导到模块 `GuiyiStreets`，告诉我 `.tpac` 和引擎 Mesh 有没有成功更新，以及有没有新报错。

> Use `asset_import_fbx` to import or reimport `D:\path\to\model.fbx` into the `GuiyiStreets` module. Tell me whether the `.tpac` and engine mesh were updated and whether there are new errors.

### 3. 生成寻路网格 + 标「能走/不能走」+ 验证通不通 / Edit the navmesh and check paths
> 给 `GuiyiStreets` 的 `Shazhou_848_R12` 做寻路网格处理：
> 1. 先用 `navmesh_inspect` 看现有寻路网格情况；
> 2. 把坐标范围 `x: [140, 175], y: [360, 390]` 标为**不能走**（`walkable: false`，挖空保存），把 `x: [152, 160], y: [360, 390]` 留作通道标为**能走**（`walkable: true`）；
> 3. 保存并在编辑器重载后，用 `navmesh_check_path` 批量测试东门 `(120, 375)` 到西市 `(210, 375)` 以及通道内外几组点通不通，把结果和路径距离列给我。

> Work on the navmesh of `Shazhou_848_R12` in `GuiyiStreets`:
> 1. Use `navmesh_inspect` to look at the current navmesh.
> 2. Mark `x: [140, 175], y: [360, 390]` as **not walkable** (`walkable: false`, saved as a cutout), and keep `x: [152, 160], y: [360, 390]` as a **walkable** passage (`walkable: true`).
> 3. After saving and reloading in the editor, use `navmesh_check_path` to batch-test the East Gate `(120, 375)` to the West Market `(210, 375)`, plus several points inside and outside the passage. List the results and path lengths.

### 4. 后台多点位巡检截图（不占屏幕） / Background screenshots from several cameras
> 打开（或保持当前）场景，用 `live_camera_screenshot`（`mode="offscreen"`，不要占我屏幕）在以下 3 个机位分别后台截图并直接分析画面有没有穿模、悬空或材质异常：
> - 机位 1：位置 `(150, 350, 18)` 看向 `(165, 380, 2)`
> - 机位 2：位置 `(200, 410, 25)` 看向 `(180, 390, 2)`
> - 机位 3：用 `mode="topdown"` 拍一张全局俯视图。

> Open the scene (or keep the current one) and use `live_camera_screenshot` (`mode="offscreen"`, do not use my screen) to take background shots from these 3 cameras. Check them for clipping, floating objects and material problems:
> - Camera 1: at `(150, 350, 18)`, looking at `(165, 380, 2)`
> - Camera 2: at `(200, 410, 25)`, looking at `(180, 390, 2)`
> - Camera 3: a full overhead view with `mode="topdown"`

### 5. 场景切换 + 一键体检 / Switch scene and run a health check
> 用 `live_open_scene` 打开 `GuiyiStreets` 模块下的 `Shazhou_848_R12`，然后执行 `live_check_scene_problems` 和 `editor_get_errors`，汇总所有缺失模型/材质/Prefab/寻路问题。

> Use `live_open_scene` to open `Shazhou_848_R12` in the `GuiyiStreets` module, then run `live_check_scene_problems` and `editor_get_errors`. Summarize all missing models, materials and prefabs, and any navmesh problems.
