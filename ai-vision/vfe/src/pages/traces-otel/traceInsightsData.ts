/**
 * Pure multi-trace service dependency aggregation and baseline diff model for
 * Architecture Insights.
 *
 * Single source of truth: every span's service and tool identity comes directly
 * from `buildCompareSideModel` in `./traceCompareData` (preserving decision >
 * memory > MCP precedence and `resolveMcpSpanInfo` resolution).
 *
 * Honest degradation rules:
 * - Only explicitly selected trace IDs are aggregated; unselected traces are
 *   strictly excluded.
 * - Failed traces stay unavailable (`null`), never fabricated as zero calls.
 * - If the active baseline trace failed or is missing, comparison pauses until
 *   the user picks a loaded trace as the new baseline.
 * - Differences report observed call counts and presence only; extra calls or
 *   added services never infer retries or task success.
 * - All tie-breaking uses locale-independent ordinal comparison.
 */
import type { NativeTraceDetailResponse } from "@/components/traces-otel/types"
import type { MemorySemanticsByServer } from "@/labs/memory/memoryDisplay"
import {
  buildCompareSideModel,
  type CompareEnhancedCall,
  type CompareSideModel,
} from "./traceCompareData"

export const MIN_INSIGHTS_TRACES = 3
export const MAX_INSIGHTS_TRACES = 5

/** Locale-independent ordinal comparison for stable, deterministic sorting. */
export function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export interface InsightsSelection {
  traceIds: string[]
  baselineTraceId: string
  isValid: boolean
}

export function parseInsightsSelection(
  searchParams: URLSearchParams
): InsightsSelection {
  const seen = new Set<string>()
  const traceIds: string[] = []
  for (const raw of searchParams.getAll("trace")) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    traceIds.push(id)
  }
  const requestedBaseline = searchParams.get("baseline")?.trim() ?? ""
  const baselineTraceId =
    requestedBaseline && seen.has(requestedBaseline)
      ? requestedBaseline
      : (traceIds[0] ?? "")
  return {
    traceIds,
    baselineTraceId,
    isValid:
      traceIds.length >= MIN_INSIGHTS_TRACES &&
      traceIds.length <= MAX_INSIGHTS_TRACES,
  }
}

export interface TraceInsightsSpanRef {
  traceId: string
  spanId: string
  status: "error" | "ok" | "unknown"
  durationMs: number | null
  offsetMs: number | null
  argsSummary: string
  group: "mcp" | "memory"
}

export type TraceInsightsCellChange =
  | "baseline"
  | "unchanged"
  | "extra_calls"
  | "fewer_calls"
  | "missing"
  | "added_service"
  | "added_tool"
  | "absent"
  | "unavailable"

export interface TraceInsightsTraceCell {
  traceId: string
  loaded: boolean
  count: number | null
  delta: number | null
  change: TraceInsightsCellChange
  spans: TraceInsightsSpanRef[]
}

export type TraceInsightsRowChange =
  | "added_service"
  | "added_tool"
  | "extra_calls"
  | "missing"
  | "fewer_calls"
  | "mixed"
  | "unchanged"

export interface TraceInsightsToolRow {
  key: string
  serviceId: string | null
  toolName: string | null
  path: string
  serviceInBaseline: boolean
  baselineCalls: number
  totalCalls: number
  tracesWithCalls: number
  extraCallsTotal: number
  extraCallTraceIds: string[]
  fewerCallTraceIds: string[]
  missingTraceIds: string[]
  addedTraceIds: string[]
  change: TraceInsightsRowChange
  cells: Record<string, TraceInsightsTraceCell>
  spans: TraceInsightsSpanRef[]
}

export interface TraceInsightsServiceSummary {
  key: string
  serviceId: string | null
  inBaseline: boolean
  baselineCalls: number
  totalCalls: number
  tracesWithCalls: number
  toolCount: number
  tools: TraceInsightsToolRow[]
}

export interface TraceInsightsTraceSummary {
  traceId: string
  status: "loaded" | "failed"
  isBaseline: boolean
  task: string | null
  model: string | null
  wallMs: number | null
  startedAt: string | null
  dependencyCallCount: number | null
  serviceCount: number | null
  services: string[]
}

export interface TraceInsightsCoverage {
  loaded: number
  total: number
  isPartial: boolean
  loadedTraceIds: string[]
  failedTraceIds: string[]
}

export type TraceInsightsModel =
  | {
      status: "all_failed"
      coverage: TraceInsightsCoverage
      baselineTraceId: string
      traces: TraceInsightsTraceSummary[]
    }
  | {
      status: "baseline_missing"
      coverage: TraceInsightsCoverage
      baselineTraceId: string
      traces: TraceInsightsTraceSummary[]
      availableBaselineIds: string[]
    }
  | {
      status: "ready"
      coverage: TraceInsightsCoverage
      baselineTraceId: string
      orderedTraceIds: string[]
      traces: TraceInsightsTraceSummary[]
      services: TraceInsightsServiceSummary[]
      rows: TraceInsightsToolRow[]
      totals: {
        totalCalls: number
        serviceCount: number
        newServiceCount: number
        toolPathCount: number
        extraCallToolCount: number
        missingToolCount: number
      }
    }

interface ProjectedDependencyCall {
  key: string
  serviceId: string | null
  toolName: string | null
  path: string
  span: TraceInsightsSpanRef
}

function projectMcpDependencyCall(
  traceId: string,
  call: CompareEnhancedCall
): ProjectedDependencyCall | null {
  if (!call.mcpIdentity) return null
  if (call.group !== "mcp" && call.group !== "memory") return null
  const serviceId = call.mcpIdentity.serverId
  const toolName =
    call.mcpIdentity.toolName ?? (serviceId ? null : call.tool || null)
  const path =
    serviceId && toolName
      ? `${serviceId}.${toolName}`
      : (serviceId ?? toolName ?? call.tool)
  const key = JSON.stringify([serviceId ?? "", toolName ?? path])
  return {
    key,
    serviceId,
    toolName,
    path,
    span: {
      traceId,
      spanId: call.spanId,
      status: call.status,
      durationMs: call.durationMs,
      offsetMs: call.offsetMs,
      argsSummary: call.argsSummary,
      group: call.group,
    },
  }
}

function compareSpans(
  left: TraceInsightsSpanRef,
  right: TraceInsightsSpanRef
): number {
  const leftOffset = left.offsetMs ?? Infinity
  const rightOffset = right.offsetMs ?? Infinity
  if (leftOffset !== rightOffset) return leftOffset - rightOffset
  return compareOrdinal(left.spanId, right.spanId)
}

function classifyCell(params: {
  isBaseline: boolean
  loaded: boolean
  count: number
  baselineCalls: number
  serviceId: string | null
  serviceInBaseline: boolean
}): TraceInsightsCellChange {
  if (!params.loaded) return "unavailable"
  if (params.isBaseline) return "baseline"
  if (params.baselineCalls > 0) {
    if (params.count === 0) return "missing"
    if (params.count > params.baselineCalls) return "extra_calls"
    if (params.count < params.baselineCalls) return "fewer_calls"
    return "unchanged"
  }
  if (params.count === 0) return "absent"
  if (params.serviceId !== null && !params.serviceInBaseline) {
    return "added_service"
  }
  return "added_tool"
}

function classifyRow(params: {
  serviceId: string | null
  serviceInBaseline: boolean
  baselineCalls: number
  extraCount: number
  fewerCount: number
  missingCount: number
}): TraceInsightsRowChange {
  if (params.baselineCalls === 0) {
    return params.serviceId !== null && !params.serviceInBaseline
      ? "added_service"
      : "added_tool"
  }
  const hasReduction = params.missingCount > 0 || params.fewerCount > 0
  if (params.extraCount > 0 && hasReduction) return "mixed"
  if (params.extraCount > 0) return "extra_calls"
  if (params.missingCount > 0 && params.fewerCount > 0) return "mixed"
  if (params.missingCount > 0) return "missing"
  if (params.fewerCount > 0) return "fewer_calls"
  return "unchanged"
}

export interface BuildTraceInsightsInput {
  selectedTraceIds: readonly string[]
  baselineTraceId: string
  detailsByTraceId: ReadonlyMap<string, NativeTraceDetailResponse>
  declared?: MemorySemanticsByServer
}

export function buildTraceInsightsModel({
  selectedTraceIds,
  baselineTraceId,
  detailsByTraceId,
  declared = {},
}: BuildTraceInsightsInput): TraceInsightsModel {
  // Deduplicate selected IDs while preserving caller order; never read outside it.
  const seenIds = new Set<string>()
  const traceIds: string[] = []
  for (const rawId of selectedTraceIds) {
    const id = rawId.trim()
    if (!id || seenIds.has(id)) continue
    seenIds.add(id)
    traceIds.push(id)
  }

  const effectiveBaseline = seenIds.has(baselineTraceId)
    ? baselineTraceId
    : (traceIds[0] ?? "")

  const sideByTraceId = new Map<string, CompareSideModel>()
  const projectedByTraceId = new Map<string, ProjectedDependencyCall[]>()
  const loadedTraceIds: string[] = []
  const failedTraceIds: string[] = []

  for (const traceId of traceIds) {
    const detail = detailsByTraceId.get(traceId)
    if (!detail) {
      failedTraceIds.push(traceId)
      continue
    }
    const side = buildCompareSideModel(detail, declared)
    const calls = side.calls
      .map((call) => projectMcpDependencyCall(traceId, call))
      .filter((entry): entry is ProjectedDependencyCall => entry !== null)
    sideByTraceId.set(traceId, side)
    projectedByTraceId.set(traceId, calls)
    loadedTraceIds.push(traceId)
  }

  const coverage: TraceInsightsCoverage = {
    loaded: loadedTraceIds.length,
    total: traceIds.length,
    isPartial: loadedTraceIds.length < traceIds.length,
    loadedTraceIds,
    failedTraceIds,
  }

  const traces: TraceInsightsTraceSummary[] = traceIds.map((traceId) => {
    const side = sideByTraceId.get(traceId)
    const calls = projectedByTraceId.get(traceId)
    if (!side || !calls) {
      return {
        traceId,
        status: "failed",
        isBaseline: traceId === effectiveBaseline,
        task: null,
        model: null,
        wallMs: null,
        startedAt: null,
        dependencyCallCount: null,
        serviceCount: null,
        services: [],
      }
    }
    const services = [
      ...new Set(
        calls
          .map((item) => item.serviceId)
          .filter((service): service is string => service !== null)
      ),
    ].sort(compareOrdinal)
    return {
      traceId,
      status: "loaded",
      isBaseline: traceId === effectiveBaseline,
      task: side.task,
      model: side.model,
      wallMs: side.wallMs,
      startedAt: side.startedAt,
      dependencyCallCount: calls.length,
      serviceCount: services.length,
      services,
    }
  })

  if (loadedTraceIds.length === 0) {
    return {
      status: "all_failed",
      coverage,
      baselineTraceId: effectiveBaseline,
      traces,
    }
  }

  if (!sideByTraceId.has(effectiveBaseline)) {
    return {
      status: "baseline_missing",
      coverage,
      baselineTraceId: effectiveBaseline,
      traces,
      availableBaselineIds: loadedTraceIds,
    }
  }

  const orderedTraceIds = [
    effectiveBaseline,
    ...traceIds.filter((id) => id !== effectiveBaseline),
  ]

  // Count baseline calls per named service to distinguish a new service from
  // a new tool on an already-used baseline service.
  const baselineServiceCalls = new Map<string, number>()
  for (const call of projectedByTraceId.get(effectiveBaseline) ?? []) {
    if (call.serviceId !== null) {
      baselineServiceCalls.set(
        call.serviceId,
        (baselineServiceCalls.get(call.serviceId) ?? 0) + 1
      )
    }
  }

  interface RowAccumulator {
    key: string
    serviceId: string | null
    toolName: string | null
    path: string
    spansByTrace: Map<string, TraceInsightsSpanRef[]>
  }

  const rowMap = new Map<string, RowAccumulator>()
  for (const traceId of loadedTraceIds) {
    for (const call of projectedByTraceId.get(traceId) ?? []) {
      let acc = rowMap.get(call.key)
      if (!acc) {
        acc = {
          key: call.key,
          serviceId: call.serviceId,
          toolName: call.toolName,
          path: call.path,
          spansByTrace: new Map(),
        }
        rowMap.set(call.key, acc)
      }
      const list = acc.spansByTrace.get(traceId)
      if (list) list.push(call.span)
      else acc.spansByTrace.set(traceId, [call.span])
    }
  }

  const rows: TraceInsightsToolRow[] = [...rowMap.values()].map((acc) => {
    const baselineCalls = acc.spansByTrace.get(effectiveBaseline)?.length ?? 0
    const serviceInBaseline =
      acc.serviceId !== null &&
      (baselineServiceCalls.get(acc.serviceId) ?? 0) > 0

    let totalCalls = 0
    let tracesWithCalls = 0
    let extraCallsTotal = 0
    const extraCallTraceIds: string[] = []
    const fewerCallTraceIds: string[] = []
    const missingTraceIds: string[] = []
    const addedTraceIds: string[] = []
    const cells: Record<string, TraceInsightsTraceCell> = {}
    const spans: TraceInsightsSpanRef[] = []

    for (const traceId of orderedTraceIds) {
      const loaded = sideByTraceId.has(traceId)
      const isBaseline = traceId === effectiveBaseline
      const traceSpans = [...(acc.spansByTrace.get(traceId) ?? [])].sort(
        compareSpans
      )
      const count = loaded ? traceSpans.length : null
      const delta = loaded && count !== null ? count - baselineCalls : null
      const change = classifyCell({
        isBaseline,
        loaded,
        count: count ?? 0,
        baselineCalls,
        serviceId: acc.serviceId,
        serviceInBaseline,
      })

      if (loaded && count !== null) {
        totalCalls += count
        if (count > 0) tracesWithCalls += 1
        spans.push(...traceSpans)
        if (!isBaseline) {
          if (change === "extra_calls") {
            extraCallsTotal += count - baselineCalls
            extraCallTraceIds.push(traceId)
          } else if (change === "fewer_calls") {
            fewerCallTraceIds.push(traceId)
          } else if (change === "missing") {
            missingTraceIds.push(traceId)
          } else if (change === "added_service" || change === "added_tool") {
            addedTraceIds.push(traceId)
          }
        }
      }

      cells[traceId] = {
        traceId,
        loaded,
        count,
        delta,
        change,
        spans: traceSpans,
      }
    }

    const change = classifyRow({
      serviceId: acc.serviceId,
      serviceInBaseline,
      baselineCalls,
      extraCount: extraCallTraceIds.length,
      fewerCount: fewerCallTraceIds.length,
      missingCount: missingTraceIds.length,
    })

    return {
      key: acc.key,
      serviceId: acc.serviceId,
      toolName: acc.toolName,
      path: acc.path,
      serviceInBaseline,
      baselineCalls,
      totalCalls,
      tracesWithCalls,
      extraCallsTotal,
      extraCallTraceIds,
      fewerCallTraceIds,
      missingTraceIds,
      addedTraceIds,
      change,
      cells,
      spans,
    }
  })

  // Sort tool paths deterministically: totalCalls desc, then ordinal path, then key.
  rows.sort((left, right) => {
    if (left.totalCalls !== right.totalCalls) {
      return right.totalCalls - left.totalCalls
    }
    const byPath = compareOrdinal(left.path, right.path)
    if (byPath !== 0) return byPath
    return compareOrdinal(left.key, right.key)
  })

  // Group rows into deterministic service summaries.
  const serviceMap = new Map<string, TraceInsightsToolRow[]>()
  for (const row of rows) {
    const serviceKey = row.serviceId ?? ""
    const group = serviceMap.get(serviceKey)
    if (group) group.push(row)
    else serviceMap.set(serviceKey, [row])
  }

  const services: TraceInsightsServiceSummary[] = [...serviceMap.entries()]
    .map(([key, tools]) => {
      const serviceId = key || null
      const tracesCallingService = new Set<string>()
      let totalCalls = 0
      let baselineCalls = 0
      for (const tool of tools) {
        totalCalls += tool.totalCalls
        baselineCalls += tool.baselineCalls
        for (const traceId of loadedTraceIds) {
          if ((tool.cells[traceId]?.count ?? 0) > 0) {
            tracesCallingService.add(traceId)
          }
        }
      }
      return {
        key,
        serviceId,
        inBaseline:
          serviceId !== null && (baselineServiceCalls.get(serviceId) ?? 0) > 0,
        baselineCalls,
        totalCalls,
        tracesWithCalls: tracesCallingService.size,
        toolCount: tools.length,
        tools,
      }
    })
    .sort((left, right) => {
      // Unattributed service bucket stays after named services.
      if ((left.serviceId === null) !== (right.serviceId === null)) {
        return left.serviceId === null ? 1 : -1
      }
      if (left.totalCalls !== right.totalCalls) {
        return right.totalCalls - left.totalCalls
      }
      return compareOrdinal(left.key, right.key)
    })

  let totalCalls = 0
  let extraCallToolCount = 0
  let missingToolCount = 0
  for (const row of rows) {
    totalCalls += row.totalCalls
    if (row.extraCallTraceIds.length > 0) extraCallToolCount += 1
    if (row.missingTraceIds.length > 0) missingToolCount += 1
  }

  const namedServices = services.filter((service) => service.serviceId !== null)
  const newServiceCount = namedServices.filter(
    (service) => !service.inBaseline
  ).length

  return {
    status: "ready",
    coverage,
    baselineTraceId: effectiveBaseline,
    orderedTraceIds,
    traces,
    services,
    rows,
    totals: {
      totalCalls,
      serviceCount: namedServices.length,
      newServiceCount,
      toolPathCount: rows.length,
      extraCallToolCount,
      missingToolCount,
    },
  }
}
