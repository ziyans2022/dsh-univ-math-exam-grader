/**
 * Proof DAG（证明依赖图）— Tarjan SCC 精确环检测 + 全路径错误传播：
 *   - 使用 Tarjan 强连通分量 (SCC) 仅定位**真正处于环内**的节点（排除无辜下游节点）；
 *   - 错误传播对下游所有节点生效（包括上游已错但下游误标为 proved 的节点）；
 *   - 明确区分结构检查与形式化验证，不把调用方自报 status=proved 等同于形式证明。
 */

export type ProofNodeRole = 'assumption' | 'lemma' | 'step' | 'conclusion'
export type ProofNodeStatus =
  | 'proved'
  | 'formally_verified'
  | 'valid_under_hyp'
  | 'verified_under_assumptions'
  | 'semantically_reviewed'
  | 'unproved'
  | 'invalid'
  | 'undecided'

export interface ProofNode {
  id: string
  claim: string
  role?: ProofNodeRole
  status: ProofNodeStatus
  evidence_status?: string
  source?: { page?: string; region?: number[] }
  note?: string
}

export interface ProofEdge {
  from: string
  to: string
  rule: string
  conditions?: string[]
  conditions_met?: boolean
}

export interface ProofDag {
  question_id: string
  version?: string
  nodes: ProofNode[]
  edges: ProofEdge[]
  target_node_ids?: string[]
}

export interface ProofDagValidation {
  valid: boolean
  structural_status: 'structurally_consistent' | 'has_cycle' | 'has_dangling_edges' | 'has_unmet_conditions' | 'has_errors'
  has_cycle: boolean
  cycle_nodes: string[]
  dangling_edges: Array<{ from: string; to: string; rule: string }>
  unmet_conditions: Array<{ from: string; to: string; rule: string; conditions: string[] }>
  root_invalid_nodes: string[]
  propagated_nodes: string[]
  proved_targets: string[]
  unproved_targets: string[]
  topo_order: string[]
  summary: string
}

function findCycleNodesTarjan(nodes: string[], adj: Map<string, string[]>): string[] {
  let index = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycleSet = new Set<string>()

  function strongConnect(v: string) {
    indices.set(v, index)
    lowlink.set(v, index)
    index++
    stack.push(v)
    onStack.add(v)

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = []
      for (;;) {
        const w = stack.pop()!
        onStack.delete(w)
        scc.push(w)
        if (w === v) break
      }
      // 只有节点数 > 1 或存在自环才是真正的循环论证
      if (scc.length > 1) {
        for (const id of scc) cycleSet.add(id)
      } else if (scc.length === 1) {
        const single = scc[0]!
        if ((adj.get(single) ?? []).includes(single)) cycleSet.add(single)
      }
    }
  }

  for (const id of nodes) {
    if (!indices.has(id)) strongConnect(id)
  }
  return [...cycleSet]
}

function isAcceptedStatus(status: ProofNodeStatus): boolean {
  return status === 'proved' || status === 'formally_verified'
}

export function validateProofDag(dag: ProofDag): ProofDagValidation {
  const nodeMap = new Map<string, ProofNode>()
  for (const n of dag.nodes ?? []) {
    if (n && n.id) nodeMap.set(n.id, n)
  }

  const adj = new Map<string, string[]>()
  const revAdj = new Map<string, string[]>()
  const inDegree = new Map<string, number>()
  for (const id of nodeMap.keys()) {
    adj.set(id, [])
    revAdj.set(id, [])
    inDegree.set(id, 0)
  }

  const danglingEdges: ProofDagValidation['dangling_edges'] = []
  const unmetConditions: ProofDagValidation['unmet_conditions'] = []

  for (const e of dag.edges ?? []) {
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) {
      danglingEdges.push({ from: e.from, to: e.to, rule: e.rule })
      continue
    }
    adj.get(e.from)!.push(e.to)
    revAdj.get(e.to)!.push(e.from)
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1)
    if (e.conditions_met === false) {
      unmetConditions.push({
        from: e.from,
        to: e.to,
        rule: e.rule,
        conditions: e.conditions ?? [],
      })
    }
  }

  // 1) Tarjan SCC 精确环检测 + Kahn 拓扑排序
  const allIds = [...nodeMap.keys()]
  const cycleNodes = findCycleNodesTarjan(allIds, adj)
  const hasCycle = cycleNodes.length > 0

  const queue: string[] = []
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id)
  }
  const topoOrder: string[] = []
  const degWork = new Map(inDegree)
  while (queue.length > 0) {
    const u = queue.shift()!
    topoOrder.push(u)
    for (const v of adj.get(u) ?? []) {
      const nextDeg = (degWork.get(v) ?? 0) - 1
      degWork.set(v, nextDeg)
      if (nextDeg === 0) queue.push(v)
    }
  }

  // 2) 全路径错误传播（即使下游节点被误标为 proved 也会被标记为 propagated）
  const tainted = new Set<string>()
  const rootInvalid: string[] = []
  const propagated: string[] = []

  const ordered = hasCycle ? allIds : topoOrder
  for (const id of ordered) {
    const node = nodeMap.get(id)!
    const parents = revAdj.get(id) ?? []
    const hasTaintedParent = parents.some(p => tainted.has(p))
    if (node.status === 'invalid') {
      if (hasTaintedParent) propagated.push(id)
      else rootInvalid.push(id)
      tainted.add(id)
    } else if (hasTaintedParent) {
      propagated.push(id)
      tainted.add(id)
    }
  }

  // 3) 目标结论判定
  const targets =
    dag.target_node_ids && dag.target_node_ids.length > 0
      ? dag.target_node_ids
      : [...nodeMap.values()].filter(n => n.role === 'conclusion').map(n => n.id)

  const provedTargets: string[] = []
  const unprovedTargets: string[] = []
  for (const tid of targets) {
    const n = nodeMap.get(tid)
    const hasUnmetIncoming = unmetConditions.some(u => u.to === tid)
    if (n && isAcceptedStatus(n.status) && !tainted.has(tid) && !hasCycle && !hasUnmetIncoming) {
      provedTargets.push(tid)
    } else {
      unprovedTargets.push(tid)
    }
  }

  let structuralStatus: ProofDagValidation['structural_status'] = 'structurally_consistent'
  if (hasCycle) structuralStatus = 'has_cycle'
  else if (danglingEdges.length > 0) structuralStatus = 'has_dangling_edges'
  else if (unmetConditions.length > 0) structuralStatus = 'has_unmet_conditions'
  else if (rootInvalid.length > 0 || unprovedTargets.length > 0) structuralStatus = 'has_errors'

  const valid = structuralStatus === 'structurally_consistent'

  const parts: string[] = []
  if (hasCycle) parts.push(`存在循环论证(${cycleNodes.join(',')})`)
  if (danglingEdges.length > 0) parts.push(`悬空边${danglingEdges.length}条`)
  if (unmetConditions.length > 0) parts.push(`定理条件未满足${unmetConditions.length}处`)
  if (rootInvalid.length > 0) parts.push(`原始错误节点(${rootInvalid.join(',')})`)
  if (propagated.length > 0) parts.push(`错误传播节点(${propagated.join(',')})`)
  if (unprovedTargets.length > 0) parts.push(`未证明结论(${unprovedTargets.join(',')})`)
  const summary = parts.length > 0 ? parts.join('；') : `结构一致（${nodeMap.size} 节点，${(dag.edges ?? []).length} 条边）`

  return {
    valid,
    structural_status: structuralStatus,
    has_cycle: hasCycle,
    cycle_nodes: cycleNodes,
    dangling_edges: danglingEdges,
    unmet_conditions: unmetConditions,
    root_invalid_nodes: rootInvalid,
    propagated_nodes: propagated,
    proved_targets: provedTargets,
    unproved_targets: unprovedTargets,
    topo_order: topoOrder,
    summary,
  }
}
