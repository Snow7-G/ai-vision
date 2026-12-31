import { AlertTriangle, Clock, RefreshCw } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import {
  formatProgressDurationMs,
  formatThroughputRate,
  hasStageActivity,
  isProgressStale,
  progressPercent,
} from "../taskProgress"
import type { TaskDTO, TaskProgressDTO } from "../types"

interface TaskLiveProgressSectionProps {
  task: TaskDTO
  reconnecting?: boolean
  onRetry?: () => void
}

export function TaskLiveProgressSection({
  task,
  reconnecting = false,
  onRetry,
}: TaskLiveProgressSectionProps) {
  const { t, i18n } = useTranslation()
  const progress = task.progress
  if (!progress) return null

  const stale = isProgressStale(task)
  const isRunning = task.status === "running"
  const samplePct = progressPercent(
    progress.samples.completed,
    progress.samples.total
  )
  const checkPct = progressPercent(
    progress.checks.completed,
    progress.checks.total
  )
  const bottleneck = progress.bottleneck

  return (
    <section
      aria-label={
        isRunning
          ? t("diagnose.job.progress.liveTitle")
          : t("diagnose.job.progress.completedTitle")
      }
      data-live-progress-attempt={progress.attempt}
      data-live-progress-sequence={progress.sequence}
      className="space-y-3 rounded-lg border border-[var(--color-border)] p-3 text-xs leading-relaxed"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-medium">
            {isRunning
              ? t("diagnose.job.progress.liveTitle")
              : t("diagnose.job.progress.completedTitle")}
          </h3>
          <Badge variant="outline" className="text-xs font-normal">
            {t(`diagnose.job.progress.phases.${progress.phase}`)}
          </Badge>
          <Badge
            variant="secondary"
            className="font-mono text-xs font-normal tabular-nums"
          >
            {t("diagnose.job.progress.attemptBadge", {
              attempt: progress.attempt,
            })}
          </Badge>
          {stale ? (
            <Badge
              role="status"
              data-progress-stale="true"
              variant="outline"
              className="gap-1 border-[var(--color-warning)] bg-[var(--color-bg-warning)] text-xs text-[var(--color-warning)]"
            >
              <AlertTriangle aria-hidden="true" className="size-3" />
              {t("diagnose.job.progress.staleBadge")}
            </Badge>
          ) : null}
        </div>
        <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground tabular-nums">
          <Clock aria-hidden="true" className="size-3" />
          {t("diagnose.job.progress.lastUpdated", {
            time: formatLocalTimestamp(
              progress.updated_at,
              i18n?.resolvedLanguage
            ),
          })}
        </span>
      </div>

      {stale ? (
        <p
          role="status"
          className="rounded-md border border-[var(--color-warning)]/40 bg-[var(--color-bg-warning)] px-2.5 py-2 text-xs text-[var(--color-warning)]"
        >
          {t("diagnose.job.progress.staleNotice", {
            seconds: Math.round(progress.stale_after_sec),
          })}
        </p>
      ) : null}

      {reconnecting ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--color-warning)]/40 bg-[var(--color-bg-warning)] px-2.5 py-2 text-xs text-[var(--color-warning)]"
        >
          <span>{t("diagnose.job.progress.reconnecting")}</span>
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={onRetry}
            >
              <RefreshCw aria-hidden="true" className="mr-1 size-3" />
              {t("common.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {bottleneck ? (
        <div
          data-progress-bottleneck={bottleneck.kind}
          data-bottleneck-stage={bottleneck.stage}
          data-bottleneck-evaluator={bottleneck.diagnoser_uuid ?? ""}
          className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-subtle)] px-2.5 py-2"
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium text-foreground">
              {t("diagnose.job.progress.bottleneckTitle")}:
            </span>
            {bottleneck.kind === "evaluator" ? (
              <>
                <span className="font-medium text-foreground">
                  {bottleneck.label}
                </span>
                {bottleneck.mode ? (
                  <Badge variant="outline" className="text-[11px] font-normal">
                    {t(`diagnose.job.progress.modes.${bottleneck.mode}`)}
                  </Badge>
                ) : null}
                {bottleneck.model_name ? (
                  <Badge
                    variant="secondary"
                    className="font-mono text-[11px] font-normal"
                  >
                    {bottleneck.model_name}
                  </Badge>
                ) : null}
                <span className="text-muted-foreground tabular-nums">
                  {t("diagnose.job.progress.bottleneckEvaluatorDetail", {
                    duration: formatProgressDurationMs(bottleneck.elapsed_ms),
                    share: bottleneck.share_pct,
                  })}
                </span>
              </>
            ) : (
              <>
                <span className="font-medium text-foreground">
                  {t(`diagnose.job.progress.stages.${bottleneck.stage}`)}
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {t("diagnose.job.progress.bottleneckStageDetail", {
                    duration: formatProgressDurationMs(bottleneck.elapsed_ms),
                    share: bottleneck.share_pct,
                  })}
                </span>
              </>
            )}
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <ProgressMetricCard
          title={t("diagnose.job.progress.samplesTitle")}
          primary={
            progress.samples.total === null
              ? `${progress.samples.completed} / —`
              : `${progress.samples.completed} / ${progress.samples.total}`
          }
          percent={samplePct}
          detail={t("diagnose.job.progress.samplesDetail", {
            inProgress: progress.samples.in_progress,
            failed: progress.samples.failed,
          })}
        />
        <ProgressMetricCard
          title={t("diagnose.job.progress.checksTitle")}
          primary={
            progress.checks.total === null
              ? `${progress.checks.completed} / —`
              : `${progress.checks.completed} / ${progress.checks.total}`
          }
          percent={checkPct}
          detail={t("diagnose.job.progress.checksDetail", {
            evaluated: progress.checks.evaluated,
            skipped: progress.checks.skipped,
            failed: progress.checks.failed,
            inProgress: progress.checks.in_progress,
          })}
        />
        <div className="rounded-md border border-[var(--color-border)] p-2.5">
          <div className="text-[11px] font-medium text-muted-foreground">
            {t("diagnose.job.progress.timingTitle")}
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 tabular-nums">
            <span>
              {t("diagnose.job.progress.wallTime", {
                value: formatProgressDurationMs(
                  progress.timing.wall_elapsed_ms
                ),
              })}
            </span>
            <span className="text-muted-foreground">·</span>
            <span>
              {t("diagnose.job.progress.cumulativeWork", {
                value: formatProgressDurationMs(
                  progress.timing.cumulative_work_ms
                ),
              })}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground tabular-nums">
            {t("diagnose.job.progress.parallelismHint", {
              ratio: progress.timing.parallelism_ratio.toFixed(2),
            })}
          </p>
        </div>
        <div className="rounded-md border border-[var(--color-border)] p-2.5">
          <div className="text-[11px] font-medium text-muted-foreground">
            {t("diagnose.job.progress.throughputTitle", {
              seconds: Math.round(progress.throughput.window_sec),
            })}
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 tabular-nums">
            <span>
              {t("diagnose.job.progress.samplesPerSec", {
                rate: formatThroughputRate(progress.throughput.samples_per_sec),
              })}
            </span>
            <span className="text-muted-foreground">·</span>
            <span>
              {t("diagnose.job.progress.checksPerSec", {
                rate: formatThroughputRate(progress.throughput.checks_per_sec),
              })}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {t("diagnose.job.progress.scoringIsolationNote")}
          </p>
        </div>
      </div>

      {bottleneck?.kind === "evaluator" ? (
        <>
          {progress.evaluators.length > 0 ? (
            <EvaluatorTimingTable progress={progress} />
          ) : null}
          {hasStageActivity(progress) ? (
            <StageTimingTable progress={progress} />
          ) : null}
        </>
      ) : (
        <>
          {hasStageActivity(progress) ? (
            <StageTimingTable progress={progress} />
          ) : null}
          {progress.evaluators.length > 0 ? (
            <EvaluatorTimingTable progress={progress} />
          ) : null}
        </>
      )}
    </section>
  )
}

function ProgressMetricCard({
  title,
  primary,
  percent,
  detail,
}: {
  title: string
  primary: string
  percent: number | null
  detail: string
}) {
  return (
    <div className="rounded-md border border-[var(--color-border)] p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {title}
        </span>
        {percent !== null ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {percent}%
          </span>
        ) : null}
      </div>
      <div className="mt-1 font-mono text-sm font-medium tabular-nums">
        {primary}
      </div>
      <div
        aria-hidden="true"
        className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-300"
          style={{ width: `${percent ?? 0}%` }}
        />
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground tabular-nums">
        {detail}
      </p>
    </div>
  )
}

function StageTimingTable({ progress }: { progress: TaskProgressDTO }) {
  const { t } = useTranslation()
  const bottleneckStage =
    progress.bottleneck?.kind === "stage" ? progress.bottleneck.stage : null
  return (
    <div className="space-y-1.5">
      <h4 className="text-xs font-medium text-foreground">
        {t("diagnose.job.progress.stageBreakdownTitle")}
      </h4>
      <div className="overflow-x-auto rounded-md border border-[var(--color-border)]">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="bg-[var(--color-bg-subtle)] text-muted-foreground">
            <tr>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.stage")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.wall")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.cumulative")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.count")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.max")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.share")}
              </th>
            </tr>
          </thead>
          <tbody>
            {progress.stages.map((stage) => {
              const isSlowest = bottleneckStage === stage.stage
              return (
                <tr
                  key={stage.stage}
                  data-stage-row={stage.stage}
                  data-slowest={isSlowest ? "true" : undefined}
                  className={cn(
                    "border-t border-[var(--color-border)] tabular-nums",
                    isSlowest && "bg-[var(--color-bg-warning)]/40"
                  )}
                >
                  <td className="px-2 py-1.5 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span>
                        {t(`diagnose.job.progress.stages.${stage.stage}`)}
                      </span>
                      {stage.active ? (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-normal"
                        >
                          {t("diagnose.job.progress.activeBadge")}
                        </Badge>
                      ) : null}
                      {isSlowest ? (
                        <Badge
                          variant="outline"
                          className="border-[var(--color-warning)] text-[10px] font-normal text-[var(--color-warning)]"
                        >
                          {t("diagnose.job.progress.slowestBadge")}
                        </Badge>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {formatProgressDurationMs(stage.wall_ms)}
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {formatProgressDurationMs(stage.cumulative_ms)}
                  </td>
                  <td className="px-2 py-1.5 font-mono">{stage.count}</td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {formatProgressDurationMs(stage.max_ms)}
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {stage.share_pct.toFixed(1)}%
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function EvaluatorTimingTable({ progress }: { progress: TaskProgressDTO }) {
  const { t } = useTranslation()
  const slowestUuid =
    progress.bottleneck?.kind === "evaluator"
      ? progress.bottleneck.diagnoser_uuid
      : null
  const sortedEvaluators = [...progress.evaluators].sort(
    (a, b) => b.cumulative_ms - a.cumulative_ms || b.max_ms - a.max_ms
  )
  return (
    <div className="space-y-1.5">
      <h4 className="text-xs font-medium text-foreground">
        {t("diagnose.job.progress.evaluatorBreakdownTitle")}
      </h4>
      <div className="overflow-x-auto rounded-md border border-[var(--color-border)]">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="bg-[var(--color-bg-subtle)] text-muted-foreground">
            <tr>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.evaluator")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.checks")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.cumulative")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.avg")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.max")}
              </th>
              <th className="px-2 py-1.5 font-normal">
                {t("diagnose.job.progress.columns.share")}
              </th>
            </tr>
          </thead>
          <tbody>
            {sortedEvaluators.map((evaluator) => {
              const isSlowest = slowestUuid === evaluator.diagnoser_uuid
              return (
                <tr
                  key={evaluator.diagnoser_uuid}
                  data-evaluator-row={evaluator.diagnoser_uuid}
                  data-slowest={isSlowest ? "true" : undefined}
                  className={cn(
                    "border-t border-[var(--color-border)] tabular-nums",
                    isSlowest && "bg-[var(--color-bg-warning)]/40"
                  )}
                >
                  <td className="px-2 py-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">
                        {evaluator.name}
                      </span>
                      <Badge
                        variant="outline"
                        className="text-[10px] font-normal"
                      >
                        {t(`diagnose.job.progress.modes.${evaluator.mode}`)}
                      </Badge>
                      {evaluator.model_name ? (
                        <Badge
                          variant="secondary"
                          className="font-mono text-[10px] font-normal"
                        >
                          {evaluator.model_name}
                        </Badge>
                      ) : null}
                      {evaluator.in_progress > 0 ? (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-normal"
                        >
                          {t("diagnose.job.progress.inProgressCount", {
                            count: evaluator.in_progress,
                          })}
                        </Badge>
                      ) : null}
                      {isSlowest ? (
                        <Badge
                          variant="outline"
                          className="border-[var(--color-warning)] text-[10px] font-normal text-[var(--color-warning)]"
                        >
                          {t("diagnose.job.progress.slowestBadge")}
                        </Badge>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {evaluator.completed}
                    {evaluator.skipped > 0
                      ? ` (${evaluator.skipped} ${t("diagnose.job.progress.skippedShort")})`
                      : ""}
                    {evaluator.failed > 0
                      ? ` · ${evaluator.failed} ${t("diagnose.job.progress.failedShort")}`
                      : ""}
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {formatProgressDurationMs(evaluator.cumulative_ms)}
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {formatProgressDurationMs(evaluator.avg_ms)}
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {formatProgressDurationMs(evaluator.max_ms)}
                  </td>
                  <td className="px-2 py-1.5 font-mono whitespace-nowrap">
                    {evaluator.share_pct.toFixed(1)}%
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function formatLocalTimestamp(iso: string, locale: string | undefined): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
}
