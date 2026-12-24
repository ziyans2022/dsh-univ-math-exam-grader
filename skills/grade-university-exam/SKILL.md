---
name: grade-university-exam
description: 批改大学数学考试答卷（PDF 扫描件 + 名单 + 标准答案）。当用户要求阅卷、批改、评分、判卷、生成成绩表或报告，或提到考试文件夹、答卷、标准答案、Rubric、给分点时使用。
---

# 大学数学答卷阅卷

本技能通过 `univ-math-exam-grader` MCP 工具完成阅卷。在 DeepSeek Harness 中，这些工具以 `mcp__univ-math-exam-grader__<工具名>` 的形式出现（例如 `mcp__univ-math-exam-grader__exam_initialize`）；下文出现的裸工具名（`exam_initialize`、`grade_record` 等）均指对应的 `mcp__univ-math-exam-grader__*` 工具。状态全部落在考试文件夹的 `.grader/` 中，因此上下文被压缩或会话中断后可以续批。所有分数由程序累加，模型只负责读卷与给出每小问的判定。

## 前置条件

考试文件夹必须位于 `GRADER_ALLOWED_ROOTS` 允许的目录内，并包含：答卷 PDF（文件名含「答卷」）、名单（xlsx/csv，文件名含「名单」）、标准答案 Markdown（文件名含「答案」）。如果工具报路径不被允许，请让用户在启动 DSH 时用环境变量 `GRADER_ALLOWED_ROOTS` 补充该目录（默认允许 `~/workspace`）。

## 流程

> **防过度思考执行纪律**：
> - 每次工具调用前仅用 1 句话确定下一步，禁止在思考中复述协议或预先规划后续学生。
> - 转写阶段只做视觉抄写，禁止解题验算；判分阶段优先调用确定性验证工具，禁止从头心算全题。
> - 同一小题最多调用 1 次 `exam_render_region` 放大重读，仍看不清直接标记 `needs_human`。
> - 一次只处理 1 名学生，完成后立即调用 `grade_record` 落盘；每 2–3 名学生建议新开会话断点续跑。
> - **并行独立调用**：无依赖关系的工具调用必须在同一步同批并行发出，不要逐个串行等待。例如一名学生的多页 `exam_render_page` 一次发完；互不依赖的查询（如 `exam_runstate` 状态与 `exam_rubric` 前缀）同批发出；多道题的 `math_property_verify` 同批发出。有依赖的仍串行：转写完成才能过覆盖门禁，门禁通过才能判分，判分完成才能 `grade_record`，全部落盘才能 `grade_finalize`。
> - **输出瘦身**：判分只回结构化数据（判定、给分点命中、分数），`quote` 仅在规则要求时给（`method_correct_calc_error`、`missing`、`needs_human` 三类），不写解释性套话、不复述题目与细则、不预告下一步。报告与分数表由 `grade_finalize` 程序生成，不受此限。

1. **初始化**：工具按需加载（`toolLoading: on-demand`），每个新会话（含子代理、断点续跑的新会话）先调用一次 `mcp__univ-math-exam-grader__load_tools` 把本流程需要的工具一次加载齐（`exam_initialize`、`exam_render_page`、`exam_render_region`、`exam_runstate`、`exam_rubric`、`grade_objective_batch`、`math_property_verify`、`grade_record`、`grade_finalize` 等），不要逐个加载。然后调用 `exam_initialize(folder_path=...)` 校验 PDF、名单与答案的哈希，返回进度与下一位学生。取固定评分前缀用 `exam_rubric(action="get_prefix")`，它会命中 prompt cache。断点续跑时先用 `exam_runstate(action="status")` 查看每份卷子的状态，只处理未完成的卷子。

2. **转写**：对每位学生的每一页，先用 `exam_render_page` 渲染整页。空白页工具会直接返回 `verdict: blank`，不附图像，不必再看。转写时不要带评分细则，以免先入为主。手写内容要整理为完整 LaTeX，判不清的地方用 `exam_render_region` 裁出局部放大（240–300 DPI）重读一次。「同上」之类的回指不要判为空白。

3. **覆盖门禁**：转写完成后调用 `exam_runstate(action="coverage_gate", student_id=...)`，确认全部题目与小问都有对应内容，并检查数学记号风险。门禁未通过则先补转写。

4. **判分**：覆盖通过后，仅依据转写文本与评分细则判分，不再传原图。计算题与证明题按给分点逐点判定为 `present`、`method_correct_calc_error`、`missing` 或 `needs_human`，只有后三类需要引用卷面原文作为 `quote`。选择题、判断题、填空题交给 `grade_objective_batch` 由程序判分。答案不唯一的积分或微分方程题，用 `math_property_verify` 做求导或代回验证。

5. **记录**：每位学生用一次 `grade_record(folder_path, student_id, page, grades=[...])` 提交，内含判分、转写与给分点命中情况。每个小问只能是三种状态之一：`scored`（已给分）、`blank`（经笔迹检测确认为空）或 `needs_human`（进入人工队列，不计入总分）。超出满分的记录会被拒绝或告警，需要修正后重新提交。

6. **收尾**：全部学生完成后调用 `grade_finalize(folder_path)`，生成报告、分数表（xlsx）与 `grade-records.json`。若返回 `status: incomplete`，说明覆盖不全，系统会拒绝写出正式报告，此时应先补齐，而不是直接加 `force`。只有在用户明确同意的情况下才使用 `force: true`。

## 注意事项

- 每处理 3 到 5 名学生，建议新开会话继续，以免旧页面图像占满上下文。
- 发现误判时，用 `exam_regression(action="add")` 写入回归集，之后用 `action="run"` 验证不会再次放行。
- 对 `needs_human` 项不要擅自给分，应留给人工复核。
- 完整协议可通过资源 `grader://protocol/full` 获取，精简协议为 `grader://protocol/core`。
