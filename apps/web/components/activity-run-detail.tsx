"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  Check,
  Clock3,
  ExternalLink,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import { showHref } from "@media-track/workflow/scope";
import type { ActivityRunDetail, ActivityStageState } from "../lib/activity-detail";

const POLL_MS = 2600;

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDuration(startedAt: string, endAt: string | number | null): string | null {
  const startMs = Date.parse(startedAt);
  const endMs =
    typeof endAt === "number"
      ? endAt
      : endAt
        ? Date.parse(endAt)
        : Number.NaN;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return null;
  }
  const totalSec = Math.floor((endMs - startMs) / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
}

function transferStatusLabel(status: ActivityRunDetail["transfers"][number]["status"]): string {
  switch (status) {
    case "succeeded":
      return "成功";
    case "failed":
      return "失败";
    case "no_target_change":
      return "无新增";
  }
}

function StageBadgeIcon({ status }: { status: ActivityStageState["status"] }) {
  if (status === "done") return <Check size={11} aria-hidden />;
  if (status === "active") return <Loader2 size={11} className="act-spin" aria-hidden />;
  if (status === "failed") return <X size={11} aria-hidden />;
  return <span className="act-stage-dot-idle" aria-hidden />;
}

export function ActivityRunDetailPanel({
  runId,
  storageId,
  isRunning,
}: {
  runId: string;
  storageId?: string | undefined;
  isRunning: boolean;
}) {
  const [detail, setDetail] = useState<ActivityRunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number | null>(null);
  const prevRunningRef = useRef(isRunning);

  useEffect(() => {
    let alive = true;
    const url = storageId
      ? `/api/activity/${encodeURIComponent(runId)}?w=${encodeURIComponent(storageId)}`
      : `/api/activity/${encodeURIComponent(runId)}`;

    const fetchDetail = async () => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!alive) return;
        if (res.status === 404) {
          setDetail(null);
          setError("该任务详情已归档或不存在。");
          setLoading(false);
          return;
        }
        if (!res.ok) {
          setError("详情加载失败，稍后自动重试。");
          setLoading(false);
          return;
        }
        const data = (await res.json()) as ActivityRunDetail;
        if (!alive) return;
        setDetail(data);
        setError(null);
        setNowMs(Date.now());
        setLoading(false);
      } catch {
        if (!alive) return;
        setError("网络波动，未能加载详细事件。");
        setLoading(false);
      }
    };

    void fetchDetail();

    // Poll while running; also when isRunning transitions true -> false, the immediate
    // fetchDetail() above captures the final terminal steps & audit events once.
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isRunning;

    if (!isRunning) {
      if (wasRunning) {
        // already triggered final fetchDetail() above
      }
      return () => {
        alive = false;
      };
    }

    const id = setInterval(() => void fetchDetail(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [runId, storageId, isRunning]);

  if (loading && !detail) {
    return (
      <div className="act-detail">
        <div className="act-detail-loading">
          <Loader2 size={14} className="act-spin" aria-hidden />
          <span>正在加载任务事件与进度…</span>
        </div>
      </div>
    );
  }

  if (error && !detail) {
    return (
      <div className="act-detail">
        <div className="act-detail-error">
          <AlertCircle size={14} aria-hidden />
          <span>{error}</span>
        </div>
      </div>
    );
  }

  if (!detail) {
    return null;
  }

  const duration = formatDuration(
    detail.startedAt,
    detail.finishedAt ?? (detail.status === "running" ? nowMs : null),
  );
  const lastApiCalls = [...detail.steps]
    .reverse()
    .find((step) => step.apiCalls !== null)?.apiCalls ?? null;
  const targetHref = showHref(detail.tmdbId, "library", storageId, detail.mediaType);

  return (
    <div className="act-detail">
      <div className="act-detail-meta">
        <span className="act-pill">{detail.kindLabel}</span>
        {duration ? (
          <span className="act-meta-item">
            <Clock3 size={12} aria-hidden />
            {detail.finishedAt ? `耗时 ${duration}` : `已运行 ${duration}`}
          </span>
        ) : null}
        {detail.episodes.airedTotal > 0 ? (
          <span className="act-meta-item">
            已确认 {detail.episodes.obtainedCount} / {detail.episodes.airedTotal} 集
          </span>
        ) : null}
        {detail.autoRequeueCount > 0 ? (
          <span className="act-pill tone-warn">
            <RefreshCw size={11} aria-hidden />
            自动重试 {detail.autoRequeueCount} 次
          </span>
        ) : null}
        {lastApiCalls !== null ? (
          <span className="act-meta-item">115 API {lastApiCalls} 次</span>
        ) : null}
        <Link className="act-show-link" href={targetHref}>
          查看影片 <ExternalLink size={12} aria-hidden />
        </Link>
      </div>

      <div className="act-stepper" role="list" aria-label="任务阶段进度">
        {detail.stages.map((stage) => (
          <div
            key={stage.id}
            role="listitem"
            className={`act-stage is-${stage.status}`}
            title={stage.stepCount > 0 ? `${stage.label}（${stage.stepCount} 步）` : stage.label}
          >
            <span className="act-stage-badge">
              <StageBadgeIcon status={stage.status} />
            </span>
            <span className="act-stage-label">{stage.label}</span>
            {stage.stepCount > 0 ? (
              <span className="act-stage-count">{stage.stepCount}</span>
            ) : null}
          </div>
        ))}
      </div>

      <div className="act-detail-block">
        <div className="act-detail-block-title">
          活动事件时间轴{detail.steps.length > 0 ? ` · ${detail.steps.length} 步` : ""}
        </div>
        {detail.steps.length === 0 ? (
          <div className="act-detail-empty">
            {detail.status === "queued" ? (
              <>
                <span>任务正在排队等待空闲 worker 认领。</span>
                {detail.episodes.missingCodes.length > 0 ? (
                  <div className="act-chip-row">
                    {detail.episodes.missingCodes.map((code) => (
                      <span key={code} className="act-ep-chip">
                        {code}
                      </span>
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <span>暂无工具执行记录。</span>
            )}
          </div>
        ) : (
          <ol className="act-timeline">
            {detail.steps.map((step, idx) => {
              const isLatest = detail.status === "running" && idx === detail.steps.length - 1;
              return (
                <li
                  key={`${step.ordinal}-${step.at}`}
                  className={`act-step${isLatest ? " is-latest" : ""}`}
                >
                  <span className="act-step-time">{formatClock(step.at)}</span>
                  <span className={`act-step-dot phase-${step.phase}`} aria-hidden />
                  <div className="act-step-content">
                    <span className="act-step-text">{step.activity}</span>
                    {step.summary ? (
                      <span className="act-step-summary">{step.summary}</span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      {detail.transfers.length > 0 || detail.auditEvents.length > 0 ? (
        <div className="act-subblocks">
          {detail.transfers.length > 0 ? (
            <div className="act-detail-block">
              <div className="act-detail-block-title">
                转存记录 · {detail.transfers.length}
              </div>
              <ul className="act-subblock-list">
                {detail.transfers.map((tr) => (
                  <li key={tr.id} className="act-subblock-item">
                    <span
                      className={`act-pill ${
                        tr.status === "succeeded"
                          ? "tone-success"
                          : tr.status === "failed"
                            ? "tone-neg"
                            : "tone-warn"
                      }`}
                    >
                      {transferStatusLabel(tr.status)}
                    </span>
                    <span className="act-subblock-title">{tr.candidateLabel}</span>
                    {tr.fileCount > 0 ? (
                      <span className="act-sub">{tr.fileCount} 个文件</span>
                    ) : null}
                    {tr.message ? (
                      <span className="act-subblock-msg">{tr.message}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {detail.auditEvents.length > 0 ? (
            <div className="act-detail-block">
              <div className="act-detail-block-title">
                系统审计事件 · {detail.auditEvents.length}
              </div>
              <ul className="act-subblock-list">
                {detail.auditEvents.map((ev, idx) => (
                  <li key={`${ev.type}-${idx}`} className="act-subblock-item">
                    <span className="act-pill">{ev.type}</span>
                    <span className="act-subblock-msg">{ev.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
