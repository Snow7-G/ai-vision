import type { EvidenceRow } from "./evidence"

export const MAX_CONSECUTIVE_RUNS = 5
export const MAX_CONSECUTIVE_RUN_REFS = 5

export type ConsecutiveFailureRun = {
  count: number
  firstRef: number
  lastRef: number
  refs: number[]
  immediateSuccessRef: number | null
}

export type ConsecutiveFailureSummary = {
  runCount: number
  failureCount: number
  maxRunLength: number
  runs: ConsecutiveFailureRun[]
}

export type ConsecutiveFailureAnnotation = {
  failureRun: number | null
  runSeq: number | null
  runRecovery: number | null
}

type SiblingTool = {
  index: number
  ref: number
  toolLabel: string | null
  service: string
  status: EvidenceRow["status"]
  startNs: bigint | null
  endNs: bigint | null
}

function parseNanoBigInt(value?: string | bigint): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = BigInt(value)
    return parsed >= 0n ? parsed : null
  }
  return null
}

function intervalNs(row: EvidenceRow): {
  startNs: bigint | null
  endNs: bigint | null
} {
  const startNs =
    parseNanoBigInt(row.startNs) ??
    (row.startMs !== null && Number.isFinite(row.startMs) && row.startMs >= 0
      ? BigInt(Math.round(row.startMs * 1_000_000))
      : null)
  if (startNs === null) return { startNs: null, endNs: null }
  const explicitEnd = parseNanoBigInt(row.endNs)
  if (explicitEnd !== null) {
    return { startNs, endNs: explicitEnd >= startNs ? explicitEnd : null }
  }
  if (
    row.durationMs !== null &&
    Number.isFinite(row.durationMs) &&
    row.durationMs >= 0
  ) {
    return {
      startNs,
      endNs: startNs + BigInt(Math.round(row.durationMs * 1_000_000)),
    }
  }
  return { startNs, endNs: null }
}

type TimedSiblingTool = Omit<SiblingTool, "startNs"> & {
  startNs: bigint
}

function isTimedSibling(item: SiblingTool): item is TimedSiblingTool {
  return item.startNs !== null
}

function annotateParentSiblings(
  siblings: TimedSiblingTool[],
  annotations: ConsecutiveFailureAnnotation[],
  allocateRunId: () => number
) {
  siblings.sort((a, b) => {
    if (a.startNs < b.startNs) return -1
    if (a.startNs > b.startNs) return 1
    return a.ref - b.ref
  })

  // Track the maximum end time among all earlier siblings under this parent.
  // A missing end time marks all later siblings as potentially overlapping.
  const maxEndBefore: (bigint | null)[] = new Array(siblings.length)
  let runningMax: bigint | null = null
  let unknownEnd = false
  for (let i = 0; i < siblings.length; i++) {
    maxEndBefore[i] = unknownEnd ? null : runningMax
    const end = siblings[i].endNs
    if (end === null) {
      unknownEnd = true
    } else if (runningMax === null || end > runningMax) {
      runningMax = end
    }
  }

  const isStrictlySequential = (i: number) => {
    if (i <= 0 || i >= siblings.length) return false
    const prev = siblings[i - 1]
    const curr = siblings[i]
    if (prev.startNs >= curr.startNs) return false
    if (i >= 2 && siblings[i - 2].startNs === prev.startNs) return false
    if (i + 1 < siblings.length && curr.startNs === siblings[i + 1].startNs)
      return false
    // Ensure prev itself did not overlap any earlier sibling under this parent.
    if (i >= 2) {
      const prevMaxEnd = maxEndBefore[i - 1]
      if (prevMaxEnd === null || prevMaxEnd > prev.startNs) return false
    }
    const maxEnd = maxEndBefore[i]
    return maxEnd !== null && maxEnd <= curr.startNs
  }

  let run: TimedSiblingTool[] = []
  const flush = (nextIndex: number) => {
    if (run.length >= 2) {
      const runId = allocateRunId()
      for (let k = 0; k < run.length; k++) {
        annotations[run[k].index] = {
          failureRun: runId,
          runSeq: k,
          runRecovery: null,
        }
      }
      if (nextIndex < siblings.length && isStrictlySequential(nextIndex)) {
        const next = siblings[nextIndex]
        const last = run[run.length - 1]
        if (
          next.status === "ok" &&
          next.toolLabel !== null &&
          next.toolLabel === last.toolLabel &&
          next.service === last.service
        ) {
          annotations[next.index] = {
            failureRun: null,
            runSeq: null,
            runRecovery: runId,
          }
        }
      }
    }
    run = []
  }

  for (let i = 0; i < siblings.length; i++) {
    const item = siblings[i]
    if (item.status === "error" && item.toolLabel !== null) {
      if (run.length > 0) {
        const prev = run[run.length - 1]
        if (
          isStrictlySequential(i) &&
          item.toolLabel === prev.toolLabel &&
          item.service === prev.service
        ) {
          run.push(item)
          continue
        }
        flush(i)
      }
      run = [item]
    } else {
      flush(i)
    }
  }
  flush(siblings.length)
}

/**
 * Identify uninterrupted runs of at least two explicit failures for the same
 * service and tool in strict non-overlapping chronological order under one
 * resolved parent span, plus an immediate subsequent success of the same tool
 * and service under the same parent when present.
 *
 * Returns opaque integer run IDs per row so raw tool/service labels and span
 * identifiers never enter the AVA interpreter.
 */
export function annotateConsecutiveToolFailures(
  rows: EvidenceRow[],
  toolLabels: (string | null)[]
): ConsecutiveFailureAnnotation[] {
  const annotations: ConsecutiveFailureAnnotation[] = rows.map(() => ({
    failureRun: null,
    runSeq: null,
    runRecovery: null,
  }))
  const byParent = new Map<string, SiblingTool[]>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row.callType !== "tool" || row.parentMissing) continue
    const parentKey = row.parentId === null ? "root:" : "id:" + row.parentId
    const { startNs, endNs } = intervalNs(row)
    const list = byParent.get(parentKey)
    const entry: SiblingTool = {
      index: i,
      ref: i + 1,
      toolLabel: toolLabels[i] ?? null,
      service: row.service?.trim() ?? "",
      status: row.status,
      startNs,
      endNs,
    }
    if (list) list.push(entry)
    else byParent.set(parentKey, [entry])
  }

  let nextRunId = 1
  const allocateRunId = () => nextRunId++
  for (const siblings of byParent.values()) {
    if (siblings.length < 2) continue
    // An untimed sibling tool under the same parent makes ordering ambiguous.
    if (!siblings.every(isTimedSibling)) continue
    annotateParentSiblings(siblings, annotations, allocateRunId)
  }

  return annotations
}

export function formatRunRange(
  run: Pick<ConsecutiveFailureRun, "firstRef" | "lastRef">
) {
  return run.firstRef === run.lastRef
    ? `[${run.firstRef}]`
    : `[${run.firstRef}]–[${run.lastRef}]`
}
