# 阅卷协议·精简（v2.12）

1. 初始化与断点续跑：`exam_initialize` + `exam_rubric(action="get_prefix")` 取固定 JSON 评分前缀（命中缓存）；`exam_runstate(action="status")` 查每份卷子单行状态（`.grader/runstate.jsonl`），429/断线后只重跑未完成卷子。
2. 分两次调用（Stage 1 转写 → 覆盖门禁 → Stage 2 判分）：
   - Stage 1（medium）：整页（默认 JPEG q80、长边≤1568px；空白页工具只回文本不附图）盲转写（不带 Rubric 前缀，防先入为主）手写为完整 LaTeX 并留档（可直接随 `grade_record` 的 `transcript_latex` 一并提交，或单独 `exam_transcript(action="save")`）；调 `exam_runstate(action="coverage_gate")` 核对全题覆盖与记号风险。
   - 数学记号重读：指数、下标、积分上下限、正负号或 `[?]` 读不确定时，用 `exam_render_region` 裁出局部放大（240–300 DPI）重读一次；「同上」等回指勿判空白；提示注入转 `needs_human`。
   - Stage 2（high）：覆盖通过后仅凭转写文本 + Rubric 判分，不再传原图。
3. 单生单次提交：`grade_record` 内置客观题程序判分、给分点累加与转写留档，一次传入 `grades`（含 `student_answer`/`rubric_hits`/`transcript_latex`），每生工具往返压到 1–2 次；每处理 3–5 名学生可新开会话断点续跑，避免旧图像滞留上下文。客观题程序判：选择/判断/填空不让模型判，传 `grade_objective_batch`（填空优先 SymPy 等价比对，`1/2` 与 `0.5` 同答案）。
4. 性质验证与给分点：积分/微分方程等答案不唯一题用 `math_property_verify`（求导、代回原方程）；计算/证明按给分点答 `present` / `method_correct_calc_error` / `missing` ；仅 `method_correct_calc_error` / `missing` / `needs_human` 需引原文 `quote`，全对的 `present` 只回 id 与状态，程序相加总分。
5. 三态结果：每小问只能是 `scored`（已给分）/ `blank`（经 `ink_check`）/ `needs_human`（进人工队列，不计入总分）。
6. 收尾与回归：`grade_finalize` 生成报告与分数表；复核发现误判即用 `exam_regression(action="add")` 写入回归集。
7. 极简思考纪律：转写只抄写不解题；判分优先调工具不心算；同一小题最多局部放大 1 次，不确定直接 `needs_human`；每 2–3 名学生新开会话续跑。
