import type { TaskDTO, TaskProgressDTO, TaskStatus } from "./types"

export const TASK_LIVE_POLL_INTERVAL_MS = 2_000
export const HISTORY_LIVE_POLL_INTERVAL_MS = 4_000

export function isActiveTaskStatus(status: TaskStatus): boolean {
  return status === "pending" || status === "dispatched" || status === "running"
}

export function sanitizeTaskProgress(task: TaskDTO): TaskDTO {
  if (!task.progress) return task
  if (task.progress.attempt < task.attempt) {
    return { ...task, progress: null }
  }
  return task
}

/**
 * Monotonic client-side guard for polling and reconnection:
 * - Rejects updates from older attempts (attempt < previous.attempt).
 * - Rejects regressions from terminal to active status within the same attempt.
 * - Rejects out-of-order lower progress sequences within the same attempt/status.
 */
export function acceptTaskUpdate(
  previous: TaskDTO | undefined,
  incomingRaw: TaskDTO
): TaskDTO {
  const incoming = sanitizeTaskProgress(incomingRaw)
  if (!previous || previous.uuid !== incoming.uuid) {
    return incoming
  }
  if (incoming.attempt < previous.attempt) {
    return previous
  }
  if (incoming.attempt > previous.attempt) {
    return incoming
  }
  if (
    !isActiveTaskStatus(previous.status) &&
    isActiveTaskStatus(incoming.status)
  ) {
    return previous
  }
  if (previous.status === incoming.status) {
    const prevProgress = previous.progress ?? null
    const nextProgress = incoming.progress ?? null
    if (prevProgress && nextProgress) {
      if (nextProgress.attempt < prevProgress.attempt) {
        return previous
      }
      if (
        nextProgress.attempt === prevProgress.attempt &&
        nextProgress.sequence < prevProgress.sequence
      ) {
        return previous
      }
    } else if (previous.status === "running" && prevProgress && !nextProgress) {
      return previous
    }
  }
  return incoming
}

/**
 * Permanent 4xx / authentication failures should stop background polling rather
 * than looping forever or presenting a transient reconnecting banner.
 */
export function isPermanentPollError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  if ("name" in error && error.name === "ApiAuthRedirectError") {
    return true
  }
  if ("statusCode" in error && typeof error.statusCode === "number") {
    const status = error.statusCode
    return status >= 400 && status < 500 && status !== 408 && status !== 429
  }
  if (
    "name" in error &&
    error.name === "ApiBusinessError" &&
    "code" in error &&
    (typeof error.code === "number" || typeof error.code === "string")
  ) {
    const numericCode = Number(error.code)
    return (
      numericCode === 3002 ||
      numericCode === 4010 ||
      numericCode === 4030 ||
      numericCode === 4040
    )
  }
  return false
}

/**
 * Computes the next polling interval for TaskDetailDialog using the guarded
 * acceptedTask when available so stale responses cannot restart polling after
 * terminal completion, and stopping immediately on permanent 4xx/auth errors.
 */
export function resolveTaskPollInterval(
  taskUuid: string | null,
  acceptedTask: TaskDTO | undefined,
  queryData: TaskDTO | undefined,
  queryError: unknown
): number | false {
  if (!taskUuid || isPermanentPollError(queryError)) {
    return false
  }
  const guarded =
    acceptedTask && acceptedTask.uuid === taskUuid
      ? acceptedTask
      : queryData && queryData.uuid === taskUuid
        ? sanitizeTaskProgress(queryData)
        : undefined
  if (!guarded) return false
  return isActiveTaskStatus(guarded.status) ? TASK_LIVE_POLL_INTERVAL_MS : false
}

/**
 * Trusts server-derived `progress.stale` as the single source of truth so
 * client clock skew cannot trigger false-positive stall warnings.
 */
export function isProgressStale(
  task: Pick<TaskDTO, "status" | "progress">
): boolean {
  return task.status === "running" && Boolean(task.progress?.stale)
}

export function progressPercent(
  completed: number,
  total: number | null
): number | null {
  if (total === null || total <= 0) return null
  return Math.min(100, Math.max(0, Math.round((completed / total) * 100)))
}

export function formatProgressDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms"
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = ms / 1000
  if (seconds < 10) return `${seconds.toFixed(2)} s`
  if (seconds < 60) return `${seconds.toFixed(1)} s`
  const minutes = Math.floor(seconds / 60)
  const remainder = Math.round(seconds % 60)
  return `${minutes}m ${remainder}s`
}

export function formatThroughputRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0"
  if (rate >= 100) return rate.toFixed(0)
  if (rate >= 10) return rate.toFixed(1)
  return rate.toFixed(2)
}

export function hasStageActivity(progress: TaskProgressDTO): boolean {
  return progress.stages.some(
    (stage) => stage.wall_ms > 0 || stage.count > 0 || stage.active
  )
}
