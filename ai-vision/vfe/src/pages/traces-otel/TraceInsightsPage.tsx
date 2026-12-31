/**
 * Architecture Insights: multi-trace (3–5) service dependency comparison
 * against a user-chosen baseline trace within one project (Space + Agent).
 *
 * Every service and tool path derives from `./traceInsightsData` (which reuses
 * `buildCompareSideModel` in `./traceCompareData` as the single source of
 * truth). Switching the baseline updates only the URL `baseline` parameter and
 * recomputes deltas in memory without refetching already-loaded traces.
 */
import { Fragment, useMemo, useState, type ReactNode } from "react"
import type { TFunction } from "i18next"
import { useQueries, useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import {
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom"
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  Network,
  Plug,
  RotateCw,
  type LucideIcon,
} from "lucide-react"

import { TONE_TAG_CLASS } from "@/components/labs/shared/labsFormat"
import { PageBreadcrumb } from "@/components/layout/PageBreadcrumb"
import { fetchNativeTraceDetail } from "@/components/traces-otel/api"
import { formatDurationMs } from "@/components/traces-otel/format"
import type { NativeTraceDetailResponse } from "@/components/traces-otel/types"
import { Button } from "@/components/ui/button"
import { useAgent } from "@/contexts/AgentContext"
import { useSpace } from "@/contexts/SpaceContext"
import { useTimeFilter } from "@/contexts/TimeFilterContext"
import { listMcpConfigs } from "@/labs/mcp/mcpApi"
import {
  declaredMemorySemantics,
  type MemorySemanticsByServer,
} from "@/labs/memory/memoryDisplay"
import { getPresetTimeWindow } from "@/lib/timeFilter"
import { cn } from "@/lib/utils"
import {
  buildTraceInsightsModel,
  MAX_INSIGHTS_TRACES,
  MIN_INSIGHTS_TRACES,
  parseInsightsSelection,
  type TraceInsightsModel,
  type TraceInsightsToolRow,
  type TraceInsightsTraceCell,
} from "./traceInsightsData"
import { useCompareTraceHref } from "./useCompareTraceHref"

type TagTone = "default" | "error" | "success" | "warning"
type RowFilter = "all" | "changed" | "added_service" | "extra_calls" | "missing"

function InsightsTag({
  tone = "default",
  className,
  children,
}: {
  tone?: TagTone
  className?: string
  children: ReactNode
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center rounded-[6px] px-2 text-xs leading-5 font-normal whitespace-nowrap",
        TONE_TAG_CLASS[tone],
        className
      )}
    >
      {children}
    </span>
  )
}

function InsightsCard({
  icon: Icon,
  title,
  summary,
  children,
}: {
  icon: LucideIcon
  title: string
  summary?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-lg border border-[var(--color-border-labs)] bg-[var(--color-bg-labs)] p-3">
      <header className="-mx-3 -mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] px-3 py-3">
        <h2 className="inline-flex min-w-0 items-center gap-2 text-sm leading-[22px] font-medium text-[var(--color-text-primary)]">
          <Icon className="size-4 shrink-0 text-[var(--color-labs)]" />
          <span className="[overflow-wrap:anywhere]">{title}</span>
        </h2>
        {summary ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5 text-[var(--color-text-description)]">
            {summary}
          </div>
        ) : null}
      </header>
      {children}
    </section>
  )
}

function shortTraceId(traceId: string): string {
  return traceId.length > 16
    ? `${traceId.slice(0, 8)}…${traceId.slice(-6)}`
    : traceId
}

function formatSignedDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : `−${Math.abs(delta)}`
}

function renderRowChangeBadges(row: TraceInsightsToolRow, t: TFunction) {
  if (row.change === "added_service") {
    return (
      <InsightsTag
        tone="default"
        className="border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]"
      >
        {t("traceInsights.badgeAddedService")}
      </InsightsTag>
    )
  }
  if (row.change === "added_tool") {
    return (
      <InsightsTag
        tone="default"
        className="border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]"
      >
        {row.serviceInBaseline
          ? t("traceInsights.badgeAddedTool")
          : t("traceInsights.cellAddedTool")}
      </InsightsTag>
    )
  }
  if (row.change === "unchanged") {
    return (
      <InsightsTag tone="default">
        {t("traceInsights.badgeUnchanged")}
      </InsightsTag>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {row.extraCallTraceIds.length > 0 ? (
        <InsightsTag tone="warning">
          {t("traceInsights.badgeExtraCalls", { count: row.extraCallsTotal })}
        </InsightsTag>
      ) : null}
      {row.missingTraceIds.length > 0 ? (
        <InsightsTag tone="error">
          {t("traceInsights.badgeMissingTraces", {
            count: row.missingTraceIds.length,
          })}
        </InsightsTag>
      ) : null}
      {row.fewerCallTraceIds.length > 0 ? (
        <InsightsTag tone="default">
          {t("traceInsights.badgeFewerCalls", {
            count: row.fewerCallTraceIds.length,
          })}
        </InsightsTag>
      ) : null}
    </div>
  )
}

function renderCellDelta(cell: TraceInsightsTraceCell, t: TFunction) {
  if (!cell.loaded || cell.count === null || cell.change === "unavailable") {
    return (
      <span className="text-xs text-[var(--color-text-description)]">
        {t("traceInsights.traceUnavailable")}
      </span>
    )
  }
  switch (cell.change) {
    case "baseline":
      return (
        <span className="text-xs text-[var(--color-labs)]">
          {t("traceInsights.baselineBadge")}
        </span>
      )
    case "added_service":
      return (
        <InsightsTag
          tone="default"
          className="border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]"
        >
          {t("traceInsights.cellAddedService")}
        </InsightsTag>
      )
    case "added_tool":
      return (
        <InsightsTag
          tone="default"
          className="border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]"
        >
          {t("traceInsights.cellAddedTool")}
        </InsightsTag>
      )
    case "extra_calls":
      return (
        <InsightsTag tone="warning">
          {t("traceInsights.cellExtraCalls", {
            delta: formatSignedDelta(cell.delta ?? 0),
          })}
        </InsightsTag>
      )
    case "fewer_calls":
      return (
        <InsightsTag tone="default">
          {t("traceInsights.cellFewerCalls", {
            delta: formatSignedDelta(cell.delta ?? 0),
          })}
        </InsightsTag>
      )
    case "missing":
      return (
        <InsightsTag tone="error">
          {t("traceInsights.cellMissing", {
            delta: formatSignedDelta(cell.delta ?? 0),
          })}
        </InsightsTag>
      )
    case "unchanged":
      return (
        <span className="text-xs text-[var(--color-text-description)]">
          {t("traceInsights.cellSame")}
        </span>
      )
    case "absent":
      return (
        <span className="text-xs text-[var(--color-text-description)]">
          {t("traceInsights.cellNotCalled")}
        </span>
      )
  }
}

function matchesRowFilter(
  row: TraceInsightsToolRow,
  filter: RowFilter
): boolean {
  if (filter === "all") return true
  if (filter === "changed") return row.change !== "unchanged"
  if (filter === "added_service") return row.change === "added_service"
  if (filter === "extra_calls") return row.extraCallTraceIds.length > 0
  return row.missingTraceIds.length > 0
}

export interface TraceInsightsViewProps {
  model: TraceInsightsModel | null
  loading: boolean
  invalidSelection: boolean
  selectedCount: number
  isRetryingFailed: boolean
  onSelectBaseline: (traceId: string) => void
  onRetryFailed: () => void
  traceHref: (traceId: string, spanId?: string) => string
}

export function TraceInsightsView({
  model,
  loading,
  invalidSelection,
  selectedCount,
  isRetryingFailed,
  onSelectBaseline,
  onRetryFailed,
  traceHref,
}: TraceInsightsViewProps) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState<RowFilter>("all")
  const [expandedRowKeys, setExpandedRowKeys] = useState<
    Record<string, boolean>
  >({})

  const toggleRow = (key: string) => {
    setExpandedRowKeys((current) => ({ ...current, [key]: !current[key] }))
  }

  if (invalidSelection) {
    return (
      <div className="flex min-h-52 flex-col items-center justify-center gap-3 rounded-lg border border-[var(--color-border-labs)] bg-[var(--color-bg-labs)] p-6 text-center text-sm text-[var(--color-text-secondary)]">
        <Network aria-hidden className="size-7 text-[var(--color-labs)]" />
        <p>
          {t("traceInsights.invalidSelection", {
            min: MIN_INSIGHTS_TRACES,
            max: MAX_INSIGHTS_TRACES,
            count: selectedCount,
          })}
        </p>
      </div>
    )
  }

  if (loading || !model) {
    return (
      <div
        role="status"
        className="flex min-h-52 flex-col items-center justify-center gap-3 rounded-lg border border-[var(--color-border-labs)] bg-[var(--color-bg-labs)] p-6 text-center text-sm text-[var(--color-text-secondary)]"
      >
        <Loader2
          aria-hidden
          className="size-6 animate-spin text-[var(--color-labs)] motion-reduce:animate-none"
        />
        <p>{t("traceInsights.loading", { count: selectedCount })}</p>
      </div>
    )
  }

  const coverageText = t("traceInsights.coverageBadge", {
    loaded: model.coverage.loaded,
    total: model.coverage.total,
  })

  if (model.status === "all_failed") {
    return (
      <div
        role="alert"
        className="flex min-h-52 flex-col items-center justify-center gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-page)] p-6 text-center text-sm text-[var(--color-text-secondary)]"
      >
        <AlertTriangle
          aria-hidden
          className="size-6 text-[var(--color-error)]"
        />
        <p className="font-medium text-[var(--color-text-primary)]">
          {t("traceInsights.allFailedTitle")}
        </p>
        <p>{t("traceInsights.allFailedBody", { coverage: coverageText })}</p>
        <Button
          size="sm"
          variant="outline"
          disabled={isRetryingFailed}
          onClick={onRetryFailed}
        >
          <RotateCw
            aria-hidden
            className={cn("size-3.5", isRetryingFailed && "animate-spin")}
          />
          {t("traceInsights.retryFailed")}
        </Button>
      </div>
    )
  }

  const filterCounts =
    model.status === "ready"
      ? {
          all: model.rows.length,
          changed: model.rows.filter((row) => row.change !== "unchanged")
            .length,
          added_service: model.rows.filter(
            (row) => row.change === "added_service"
          ).length,
          extra_calls: model.rows.filter(
            (row) => row.extraCallTraceIds.length > 0
          ).length,
          missing: model.rows.filter((row) => row.missingTraceIds.length > 0)
            .length,
        }
      : null

  const visibleRows =
    model.status === "ready"
      ? model.rows.filter((row) => matchesRowFilter(row, filter))
      : []

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <InsightsCard
        icon={Network}
        title={t("traceInsights.tracesCardTitle")}
        summary={
          <>
            <InsightsTag
              tone={model.coverage.isPartial ? "warning" : "default"}
            >
              {coverageText}
            </InsightsTag>
            <span>
              {t("traceInsights.activeBaselineLabel", {
                traceId: shortTraceId(model.baselineTraceId),
              })}
            </span>
          </>
        }
      >
        {model.status === "baseline_missing" ? (
          <div
            role="alert"
            data-testid="insights-baseline-missing"
            className="flex flex-col gap-3 rounded-lg border border-[var(--color-error)]/40 bg-[var(--color-bg-page)] p-4 text-sm"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-[var(--color-error)]"
              />
              <div className="flex min-w-0 flex-col gap-1">
                <p className="font-medium text-[var(--color-text-primary)]">
                  {t("traceInsights.baselineMissingTitle")}
                </p>
                <p className="text-xs leading-5 text-[var(--color-text-secondary)]">
                  {t("traceInsights.baselineMissingBody", {
                    traceId: model.baselineTraceId,
                    loaded: model.coverage.loaded,
                    total: model.coverage.total,
                  })}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {model.availableBaselineIds.map((candidateId) => (
                <Button
                  key={candidateId}
                  size="sm"
                  onClick={() => onSelectBaseline(candidateId)}
                >
                  {t("traceInsights.pickBaselineAction", {
                    traceId: shortTraceId(candidateId),
                  })}
                </Button>
              ))}
              <Button
                size="sm"
                variant="outline"
                disabled={isRetryingFailed}
                onClick={onRetryFailed}
              >
                <RotateCw
                  aria-hidden
                  className={cn("size-3.5", isRetryingFailed && "animate-spin")}
                />
                {t("traceInsights.retryFailed")}
              </Button>
            </div>
          </div>
        ) : model.coverage.isPartial ? (
          <div
            role="status"
            data-testid="insights-partial-coverage"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-warning)]/40 bg-[var(--color-bg-page)] px-3 py-2.5 text-xs leading-5 text-[var(--color-text-secondary)]"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
              />
              <span className="[overflow-wrap:anywhere]">
                {t("traceInsights.partialCoverageNotice", {
                  loaded: model.coverage.loaded,
                  total: model.coverage.total,
                  failedIds: model.coverage.failedTraceIds.join(", "),
                })}
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={isRetryingFailed}
              onClick={onRetryFailed}
            >
              <RotateCw
                aria-hidden
                className={cn("size-3.5", isRetryingFailed && "animate-spin")}
              />
              {t("traceInsights.retryFailed")}
            </Button>
          </div>
        ) : null}

        <div
          role="list"
          aria-label={t("traceInsights.tracesCardTitle")}
          className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3"
        >
          {model.traces.map((trace) => {
            const loaded = trace.status === "loaded"
            return (
              <div
                key={trace.traceId}
                role="listitem"
                data-testid={`insights-trace-card-${trace.traceId}`}
                className={cn(
                  "flex min-w-0 flex-col justify-between gap-2 rounded-lg border bg-[var(--color-bg-page)] p-3",
                  trace.isBaseline
                    ? "border-[var(--color-labs)] ring-1 ring-[var(--color-border-labs)]"
                    : "border-[var(--color-border)]"
                )}
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className="min-w-0 truncate font-mono text-xs font-medium text-[var(--color-text-primary)]"
                      title={trace.traceId}
                    >
                      {trace.traceId}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {trace.isBaseline ? (
                        <InsightsTag
                          tone="default"
                          className="border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]"
                        >
                          {t("traceInsights.baselineBadge")}
                        </InsightsTag>
                      ) : null}
                      {!loaded ? (
                        <InsightsTag tone="error">
                          {t("traceInsights.traceFailedBadge")}
                        </InsightsTag>
                      ) : null}
                    </div>
                  </div>
                  {loaded ? (
                    <>
                      <p className="line-clamp-1 text-xs text-[var(--color-text-secondary)]">
                        {trace.task || t("traceCompare.metricNotReported")}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-text-description)]">
                        <span>
                          {t("traceInsights.traceCallCount", {
                            count: trace.dependencyCallCount ?? 0,
                          })}
                          {" · "}
                          {t("traceInsights.traceServiceCount", {
                            count: trace.serviceCount ?? 0,
                          })}
                        </span>
                        {trace.wallMs !== null ? (
                          <span>{formatDurationMs(trace.wallMs)}</span>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <p className="text-xs text-[var(--color-text-description)]">
                      {t("traceInsights.traceLoadFailedNote")}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] pt-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={trace.isBaseline ? "secondary" : "outline"}
                    disabled={!loaded || trace.isBaseline}
                    aria-pressed={trace.isBaseline}
                    onClick={() => onSelectBaseline(trace.traceId)}
                  >
                    {trace.isBaseline
                      ? t("traceInsights.currentBaseline")
                      : t("traceInsights.setAsBaseline")}
                  </Button>
                  {loaded ? (
                    <Link
                      to={traceHref(trace.traceId)}
                      className="inline-flex items-center gap-1 rounded text-xs text-[var(--color-labs)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]"
                    >
                      {t("traceCompare.viewTrace")}
                      <ExternalLink aria-hidden className="size-3" />
                    </Link>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>

        <p className="text-xs leading-5 text-[var(--color-text-description)]">
          {t("traceInsights.honestScopeNote")}
        </p>
      </InsightsCard>

      {model.status === "ready" ? (
        <>
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-[var(--color-border-labs)] bg-[var(--color-border-labs)] lg:grid-cols-4">
            <div className="flex flex-col gap-1 bg-[var(--color-bg-page)] p-3">
              <span className="text-xs text-[var(--color-text-secondary)]">
                {t("traceInsights.metricTotalCalls")}
              </span>
              <span
                data-testid="insights-total-calls"
                className="font-stats text-xl font-semibold text-[var(--color-text-primary)]"
              >
                {model.totals.totalCalls}
              </span>
              <span className="text-xs text-[var(--color-text-description)]">
                {coverageText}
              </span>
            </div>
            <div className="flex flex-col gap-1 bg-[var(--color-bg-page)] p-3">
              <span className="text-xs text-[var(--color-text-secondary)]">
                {t("traceInsights.metricServices")}
              </span>
              <span
                data-testid="insights-service-count"
                className="font-stats text-xl font-semibold text-[var(--color-text-primary)]"
              >
                {model.totals.serviceCount}
              </span>
              <span className="text-xs text-[var(--color-text-description)]">
                {t("traceInsights.metricNewServices", {
                  count: model.totals.newServiceCount,
                })}
              </span>
            </div>
            <div className="flex flex-col gap-1 bg-[var(--color-bg-page)] p-3">
              <span className="text-xs text-[var(--color-text-secondary)]">
                {t("traceInsights.metricExtraCallPaths")}
              </span>
              <span
                data-testid="insights-extra-call-paths"
                className="font-stats text-xl font-semibold text-[var(--color-text-primary)]"
              >
                {model.totals.extraCallToolCount}
              </span>
              <span className="text-xs text-[var(--color-text-description)]">
                {t("traceInsights.metricExtraCallHint")}
              </span>
            </div>
            <div className="flex flex-col gap-1 bg-[var(--color-bg-page)] p-3">
              <span className="text-xs text-[var(--color-text-secondary)]">
                {t("traceInsights.metricMissingPaths")}
              </span>
              <span
                data-testid="insights-missing-paths"
                className="font-stats text-xl font-semibold text-[var(--color-text-primary)]"
              >
                {model.totals.missingToolCount}
              </span>
              <span className="text-xs text-[var(--color-text-description)]">
                {t("traceInsights.metricMissingHint")}
              </span>
            </div>
          </div>

          <InsightsCard
            icon={Plug}
            title={t("traceInsights.dependenciesCardTitle")}
            summary={
              filterCounts ? (
                <div
                  role="group"
                  aria-label={t("traceInsights.filterGroupLabel")}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {(
                    [
                      ["all", t("traceInsights.filterAll")],
                      ["changed", t("traceInsights.filterChanged")],
                      ["added_service", t("traceInsights.filterAddedServices")],
                      ["extra_calls", t("traceInsights.filterExtraCalls")],
                      ["missing", t("traceInsights.filterMissing")],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={filter === key}
                      onClick={() => setFilter(key)}
                      className={cn(
                        "inline-flex h-6 items-center gap-1 rounded-md border px-2 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]",
                        filter === key
                          ? "border-[var(--color-labs)] bg-[var(--color-bg-page)] font-medium text-[var(--color-labs)]"
                          : "border-[var(--color-border)] bg-transparent text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-page)]"
                      )}
                    >
                      <span>{label}</span>
                      <span className="font-stats opacity-80">
                        {filterCounts[key]}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null
            }
          >
            {model.rows.length === 0 ? (
              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-page)] p-6 text-center text-sm text-[var(--color-text-secondary)]">
                {t("traceInsights.noDependencies")}
              </div>
            ) : visibleRows.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-page)] p-6 text-center text-sm text-[var(--color-text-secondary)]">
                <p>{t("traceInsights.noMatchingDependencies")}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setFilter("all")}
                >
                  {t("traceCompare.showAllCalls")}
                </Button>
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-page)]">
                <table className="w-full min-w-[760px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--color-border)] bg-[var(--color-bg-labs)] text-[var(--color-text-secondary)]">
                      <th scope="col" className="px-3 py-2.5 font-medium">
                        {t("traceInsights.colDependencyPath")}
                      </th>
                      <th scope="col" className="px-3 py-2.5 font-medium">
                        {t("traceInsights.colChange")}
                      </th>
                      <th scope="col" className="px-3 py-2.5 font-medium">
                        {t("traceInsights.colTotalCalls")}
                      </th>
                      {model.orderedTraceIds.map((traceId) => {
                        const isBaseline = traceId === model.baselineTraceId
                        return (
                          <th
                            key={traceId}
                            scope="col"
                            className="px-3 py-2.5 font-medium"
                          >
                            <div className="flex flex-col gap-0.5">
                              <span
                                className="font-mono text-[var(--color-text-primary)]"
                                title={traceId}
                              >
                                {shortTraceId(traceId)}
                              </span>
                              <span className="text-[11px] font-normal text-[var(--color-text-description)]">
                                {isBaseline
                                  ? t("traceInsights.baselineColumnLabel")
                                  : t("traceInsights.comparedColumnLabel")}
                              </span>
                            </div>
                          </th>
                        )
                      })}
                      <th
                        scope="col"
                        className="px-3 py-2.5 text-right font-medium"
                      >
                        {t("traceInsights.colSourceSpans")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((row, rowIndex) => {
                      const expanded = !!expandedRowKeys[row.key]
                      const panelId = `insights-spans-row-${rowIndex}`
                      const colSpan = model.orderedTraceIds.length + 4
                      return (
                        <Fragment key={row.key}>
                          <tr
                            data-testid={`insights-row-${row.path}`}
                            className="border-b border-[var(--color-border)] align-top hover:bg-[var(--color-bg-labs)]/40"
                          >
                            <td className="px-3 py-2.5">
                              <div className="flex flex-col gap-1">
                                <span className="font-mono text-xs font-medium text-[var(--color-text-primary)]">
                                  {row.path}
                                </span>
                                <span className="text-[11px] text-[var(--color-text-description)]">
                                  {row.serviceId
                                    ? t("traceInsights.serviceLabel", {
                                        service: row.serviceId,
                                      })
                                    : t("traceInsights.unattributedService")}
                                </span>
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              {renderRowChangeBadges(row, t)}
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex flex-col gap-0.5">
                                <span
                                  data-testid={`insights-total-${row.path}`}
                                  className="font-stats text-sm font-semibold text-[var(--color-text-primary)]"
                                >
                                  {row.totalCalls}
                                </span>
                                <span className="text-[11px] text-[var(--color-text-description)]">
                                  {t("traceInsights.tracesPresence", {
                                    present: row.tracesWithCalls,
                                    loaded: model.coverage.loaded,
                                  })}
                                </span>
                              </div>
                            </td>
                            {model.orderedTraceIds.map((traceId) => {
                              const cell = row.cells[traceId]
                              return (
                                <td
                                  key={traceId}
                                  data-testid={`insights-cell-${row.path}-${traceId}`}
                                  className="px-3 py-2.5"
                                >
                                  <div className="flex flex-col items-start gap-1">
                                    <span className="font-stats text-sm font-medium text-[var(--color-text-primary)]">
                                      {cell?.loaded && cell.count !== null
                                        ? cell.count
                                        : "—"}
                                    </span>
                                    {cell ? renderCellDelta(cell, t) : null}
                                  </div>
                                </td>
                              )
                            })}
                            <td className="px-3 py-2.5 text-right">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-expanded={expanded}
                                aria-controls={panelId}
                                onClick={() => toggleRow(row.key)}
                                className="h-7 gap-1 px-2 text-xs text-[var(--color-labs)] hover:bg-[var(--color-bg-labs-tag)] hover:text-[var(--color-labs)]"
                              >
                                {expanded ? (
                                  <ChevronDown
                                    aria-hidden
                                    className="size-3.5"
                                  />
                                ) : (
                                  <ChevronRight
                                    aria-hidden
                                    className="size-3.5"
                                  />
                                )}
                                {t("traceInsights.inspectSpans", {
                                  count: row.spans.length,
                                })}
                              </Button>
                            </td>
                          </tr>
                          {expanded ? (
                            <tr
                              id={panelId}
                              data-testid={`insights-spans-${row.path}`}
                              className="border-b border-[var(--color-border)] bg-[var(--color-bg-labs)]/60"
                            >
                              <td colSpan={colSpan} className="px-4 py-3">
                                <div className="flex flex-col gap-2">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-medium text-[var(--color-text-primary)]">
                                      {t("traceInsights.sourceSpansHeading", {
                                        path: row.path,
                                        count: row.spans.length,
                                      })}
                                    </span>
                                  </div>
                                  <div className="overflow-x-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg-page)]">
                                    <table className="w-full min-w-[600px] border-collapse text-left text-xs">
                                      <thead>
                                        <tr className="border-b border-[var(--color-border)] text-[var(--color-text-secondary)]">
                                          <th
                                            scope="col"
                                            className="px-2.5 py-2 font-medium"
                                          >
                                            {t("traceInsights.colSpanTrace")}
                                          </th>
                                          <th
                                            scope="col"
                                            className="px-2.5 py-2 font-medium"
                                          >
                                            {t("traceCompare.colSpanId")}
                                          </th>
                                          <th
                                            scope="col"
                                            className="px-2.5 py-2 font-medium"
                                          >
                                            {t("traceCompare.colStatus")}
                                          </th>
                                          <th
                                            scope="col"
                                            className="px-2.5 py-2 font-medium"
                                          >
                                            {t("traceCompare.colDuration")}
                                          </th>
                                          <th
                                            scope="col"
                                            className="px-2.5 py-2 font-medium"
                                          >
                                            {t("traceCompare.colArgs")}
                                          </th>
                                          <th
                                            scope="col"
                                            className="px-2.5 py-2 text-right font-medium"
                                          >
                                            {t("traceCompare.colViewRun")}
                                          </th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {row.spans.map((span) => (
                                          <tr
                                            key={`${span.traceId}:${span.spanId}`}
                                            className="border-t border-[var(--color-border)]"
                                          >
                                            <td className="px-2.5 py-2">
                                              <div className="flex items-center gap-1.5">
                                                <span
                                                  className="font-mono text-[var(--color-text-primary)]"
                                                  title={span.traceId}
                                                >
                                                  {shortTraceId(span.traceId)}
                                                </span>
                                                {span.traceId ===
                                                model.baselineTraceId ? (
                                                  <InsightsTag
                                                    tone="default"
                                                    className="border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]"
                                                  >
                                                    {t(
                                                      "traceInsights.baselineBadge"
                                                    )}
                                                  </InsightsTag>
                                                ) : null}
                                              </div>
                                            </td>
                                            <td className="px-2.5 py-2 font-mono text-[var(--color-text-secondary)]">
                                              {span.spanId}
                                            </td>
                                            <td className="px-2.5 py-2">
                                              <InsightsTag
                                                tone={
                                                  span.status === "error"
                                                    ? "error"
                                                    : span.status === "ok"
                                                      ? "success"
                                                      : "default"
                                                }
                                              >
                                                {span.status === "error"
                                                  ? t(
                                                      "traceCompare.statusError"
                                                    )
                                                  : span.status === "ok"
                                                    ? t("traceCompare.statusOk")
                                                    : t(
                                                        "spanContent.statusUnknown"
                                                      )}
                                              </InsightsTag>
                                            </td>
                                            <td className="px-2.5 py-2 font-stats text-[var(--color-text-secondary)]">
                                              {span.durationMs !== null
                                                ? formatDurationMs(
                                                    span.durationMs
                                                  )
                                                : t(
                                                    "traceCompare.metricNotReported"
                                                  )}
                                            </td>
                                            <td className="max-w-xs truncate px-2.5 py-2 font-mono text-[var(--color-text-secondary)]">
                                              {span.argsSummary || "—"}
                                            </td>
                                            <td className="px-2.5 py-2 text-right">
                                              <Link
                                                to={traceHref(
                                                  span.traceId,
                                                  span.spanId
                                                )}
                                                aria-label={t(
                                                  "traceInsights.openSourceSpanAria",
                                                  {
                                                    traceId: span.traceId,
                                                    spanId: span.spanId,
                                                  }
                                                )}
                                                className="inline-flex items-center gap-1 rounded text-xs text-[var(--color-labs)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]"
                                              >
                                                {t("traceInsights.openSpan")}
                                                <ExternalLink
                                                  aria-hidden
                                                  className="size-3"
                                                />
                                              </Link>
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </InsightsCard>
        </>
      ) : null}
    </div>
  )
}

export function TraceInsightsPage() {
  const { t } = useTranslation()
  const [searchParams] = useSearchParams()
  const { state } = useLocation()
  const navigate = useNavigate()
  const { timeRange, isCustom, fromTimestamp, toTimestamp, queryRefreshTick } =
    useTimeFilter()
  const criteria = useMemo(
    () => ({
      window: isCustom
        ? { from: fromTimestamp, to: toTimestamp }
        : getPresetTimeWindow(timeRange),
      refreshTick: queryRefreshTick,
    }),
    [timeRange, isCustom, fromTimestamp, toTimestamp, queryRefreshTick]
  )
  const { from, to } = criteria.window

  const { currentSpace } = useSpace()
  const { currentAgent, loading: agentLoading } = useAgent()
  const spaceId = currentSpace?.id ?? ""
  const agentProduct = currentAgent?.agent_product ?? ""
  const agentUuid = currentAgent?.uuid ?? null
  const traceHref = useCompareTraceHref(from, to)

  const selection = useMemo(
    () => parseInsightsSelection(searchParams),
    [searchParams]
  )

  const configsQuery = useQuery({
    queryKey: ["labs", "mcp", "configs", spaceId],
    queryFn: ({ signal }) => listMcpConfigs(spaceId, signal),
    staleTime: 60_000,
    enabled: !!spaceId && selection.isValid,
    retry: false,
  })

  const declared: MemorySemanticsByServer = useMemo(
    () => declaredMemorySemantics(configsQuery.data ?? []),
    [configsQuery.data]
  )

  // Baseline trace ID is intentionally omitted from every query key so
  // switching baselines recomputes deltas immediately with zero refetches.
  const traceQueries = useQueries({
    queries: (selection.isValid ? selection.traceIds : []).map((traceId) => ({
      queryKey: [
        "trace-insights",
        "detail",
        spaceId,
        traceId,
        from,
        to,
        agentProduct,
        agentUuid,
        criteria.refreshTick,
      ],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const resp = await fetchNativeTraceDetail(spaceId, traceId, {
          agentProduct,
          agentUuid,
          from: from || undefined,
          to: to || undefined,
          signal,
        })
        if (resp.code !== 0) {
          throw new Error(resp.message || "trace detail unavailable")
        }
        return resp.data as NativeTraceDetailResponse
      },
      enabled: !!spaceId && !agentLoading && !!traceId && selection.isValid,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
      retry: false,
    })),
  })

  const initialLoading =
    selection.isValid &&
    !!spaceId &&
    (agentLoading ||
      configsQuery.isPending ||
      traceQueries.some((query) => query.isPending))

  const isRetryingFailed = traceQueries.some(
    (query) => query.isError && query.isFetching
  )

  const model = useMemo(() => {
    if (!selection.isValid || initialLoading) return null
    const detailsByTraceId = new Map<string, NativeTraceDetailResponse>()
    selection.traceIds.forEach((traceId, index) => {
      const query = traceQueries[index]
      if (query?.isSuccess && !query.isFetching && query.data) {
        detailsByTraceId.set(traceId, query.data)
      }
    })
    return buildTraceInsightsModel({
      selectedTraceIds: selection.traceIds,
      baselineTraceId: selection.baselineTraceId,
      detailsByTraceId,
      declared,
    })
  }, [selection, initialLoading, traceQueries, declared])

  const selectBaseline = (nextBaseline: string) => {
    if (!selection.traceIds.includes(nextBaseline)) return
    if (nextBaseline === selection.baselineTraceId) return
    const next = new URLSearchParams(searchParams)
    next.set("baseline", nextBaseline)
    navigate(
      { search: next.toString() },
      { replace: true, state: state ?? undefined }
    )
  }

  const retryFailed = () => {
    for (const query of traceQueries) {
      if (query.isError) void query.refetch()
    }
  }

  const backToTraceList = () => {
    if (state?.fromTraceList === true) {
      if (typeof state.implicitSpaceReturnSearch === "string") {
        const params = new URLSearchParams(state.implicitSpaceReturnSearch)
        if (params.get("spaceId") !== spaceId) {
          navigate(
            { pathname: "/trace", search: params.toString() },
            { replace: true }
          )
          return
        }
      }
      navigate(-1)
      return
    }
    const params = new URLSearchParams(searchParams)
    for (const key of ["trace", "baseline"]) params.delete(key)
    navigate(
      { pathname: "/trace", search: params.toString() },
      { replace: true }
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-4 overflow-x-clip px-4 pt-3 pb-6">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <PageBreadcrumb
          pageTitle={t("traceInsights.title")}
          agentProduct={agentProduct}
        />
        <Button variant="outline" size="sm" onClick={backToTraceList}>
          ← {t("traceCompare.back")}
        </Button>
      </div>
      <TraceInsightsView
        key={JSON.stringify([
          spaceId,
          agentProduct,
          agentUuid,
          selection.traceIds,
          isCustom ? [from, to] : timeRange,
          criteria.refreshTick,
        ])}
        model={model}
        loading={initialLoading}
        invalidSelection={!selection.isValid}
        selectedCount={selection.traceIds.length}
        isRetryingFailed={isRetryingFailed}
        onSelectBaseline={selectBaseline}
        onRetryFailed={retryFailed}
        traceHref={traceHref}
      />
    </div>
  )
}
