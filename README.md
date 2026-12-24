# dsh-univ-math-exam-grader

数学答卷自动阅卷的 **DeepSeek Harness (DSH) 插件**（v2.12.0，适用于大学与中学数学），
由同名 Claude 插件 `univ-math-exam-grader` 改造而来：阅卷核心（本地 MCP Server、评分协议、
提示词）原样保留，入口换成 DSH 的 bundle patch + skill 注册。

安装后 DSH 里多两样东西：

- **技能** `grade-university-exam`：批改数学考试答卷（大学与中学）的完整流程（初始化 → 转写 →
  覆盖门禁 → 判分 → 记录 → 收尾），状态落在考试文件夹的 `.grader/` 中，可断点续批。
- **MCP 工具** `mcp__univ-math-exam-grader__<工具名>`：本地 stdio MCP Server
  （`dist/mcp/server.js`）提供的 24 个工具（默认列表暴露 19 个常用工具，
  设置 `GRADER_TOOLSET=full` 暴露全部），包括 `exam_initialize`、`exam_render_page`、
  `exam_render_region`、`grade_objective_batch`、`grade_record`、`grade_finalize` 等；
  另有 `grader://protocol/core`、`grader://protocol/full` 两个协议资源。

所有分数由程序累加，模型只负责读卷与给出每小问的判定。服务器不调用任何外部模型接口。

## 安装

需要 Node.js ≥ 20 与 DeepSeek Harness。把插件装进某个 profile（以 web 为例）：

```bash
dsh plugin --profile web add dsh-univ-math-exam-grader
# 或从本地 tarball / 目录安装：
dsh plugin --profile web add /path/to/dsh-univ-math-exam-grader-2.12.0.tgz
```

headless profile 同理：`dsh plugin --profile headless add <包>`。
重启（或新开会话）后技能与 `mcp__univ-math-exam-grader__*` 工具即可用。

## 使用

考试文件夹必须包含：答卷 PDF（文件名含「答卷」）、名单（xlsx/csv，文件名含「名单」）、
标准答案 Markdown（文件名含「答案」）。然后在 DSH 里直接说，例如：

> 批改 ~/workspace/exams/高数期末 这个考试文件夹

模型会按 `grade-university-exam` 技能流程调用阅卷工具。完整协议见
`references/grading-protocol.md`（精简版 `references/protocol-compact.md`）。

## GRADER_ALLOWED_ROOTS（允许访问的目录）

MCP Server 只允许访问白名单目录内的考试文件夹（路径会解析符号链接后校验）。

- **默认**：`~/workspace`。
- **覆盖**：启动 DSH 前设置环境变量 `GRADER_ALLOWED_ROOTS`，逗号或分号分隔多个绝对路径：

```bash
GRADER_ALLOWED_ROOTS="$HOME/workspace,/data/exams" dsh web
```

工具报「路径不在 GRADER_ALLOWED_ROOTS 允许范围内」时，把考试文件夹所在目录加进该变量后重启 DSH。

## 可视化阅卷工作台（可选）

```bash
node node_modules/dsh-univ-math-exam-grader/dist/workbench/server.js /path/to/exam-folder 4310
# 浏览器打开 http://127.0.0.1:4310
```

## 开发

```bash
npm install
npm run build   # tsc 编译 src/ 到 dist/
npm test        # node --test tests/*.test.mjs
```

## 说明

- 本包是 DSH 入口（`index.js` + `cordis.patch.yml`）；原 Claude 插件的
  `.claude-plugin/`、`manifest.json`、`.mcp.json` 等 Claude 专属文件不在本包内，
  阅卷协议实质未改动，仅技能正文把工具名适配为 DSH 的 `mcp__univ-math-exam-grader__*` 形式。
- License: MIT。
