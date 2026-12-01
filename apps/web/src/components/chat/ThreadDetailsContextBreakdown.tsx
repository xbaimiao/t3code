import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  EnvironmentId,
  ThreadContextUsageBreakdown,
  ThreadContextUsageCategory,
  ThreadContextUsageCategoryId,
  ThreadId,
} from "@t3tools/contracts";
import { formatPercent } from "@t3tools/shared/usageFormat";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { threadContextUsageBreakdownRead } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import type { UsageTone } from "./ThreadDetailsUsage";

const CATEGORY_LABELS: Record<ThreadContextUsageCategoryId, string> = {
  system_prompt: msg("System prompt"),
  system_tools: msg("Built-in tools"),
  mcp_tools: msg("MCP tools"),
  mcp_instructions: msg("MCP instructions"),
  skills: msg("Skills"),
  rules: msg("Rules & memory"),
  custom_agents: msg("Custom agents"),
  messages: msg("Messages & tools"),
  autocompact_buffer: msg("Auto-compact buffer"),
  other: msg("Built-in & other"),
};

const CATEGORY_COLORS: Record<ThreadContextUsageCategoryId, string> = {
  system_prompt: "#38bdf8",
  system_tools: "#06b6d4",
  mcp_tools: "#8b5cf6",
  mcp_instructions: "#a855f7",
  skills: "#f59e0b",
  rules: "#10b981",
  custom_agents: "#ec4899",
  messages: "#3b82f6",
  autocompact_buffer: "#64748b",
  other: "#71717a",
};

function categoryKey(category: ThreadContextUsageCategory): string {
  return `${category.kind}:${category.id}:${category.label ?? ""}`;
}

function formatBreakdownTokens(tokens: number, estimated: boolean): string {
  const formatted = formatContextWindowTokens(tokens);
  return estimated ? `~${formatted}` : formatted;
}

export function ThreadDetailsContextBreakdown({
  environmentId,
  threadId,
  usage,
  usedPercent,
  tone,
  tick,
  value,
  ariaValue,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly usage: ContextWindowSnapshot;
  readonly usedPercent: number | null;
  readonly tone: UsageTone;
  readonly tick: number | null;
  readonly value: string;
  readonly ariaValue: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const readBreakdown = useAtomCommand(threadContextUsageBreakdownRead, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [breakdown, setBreakdown] = useState<ThreadContextUsageBreakdown | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const requestIdRef = useRef(0);

  const loadBreakdown = () => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setFailed(false);
    void readBreakdown({ environmentId, input: { threadId } })
      .then((result) => {
        if (requestIdRef.current !== requestId) return;
        if (result._tag === "Failure") {
          setFailed(true);
          return;
        }
        setBreakdown(result.value);
      })
      .finally(() => {
        if (requestIdRef.current !== requestId) return;
        setLoading(false);
      });
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      loadBreakdown();
    }
  };

  const toggleExpanded = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const label = gt("Context", { $context: "context window row label" });
  const usedCategories = breakdown?.categories.filter((entry) => entry.kind === "used") ?? [];
  const bufferCategories = breakdown?.categories.filter((entry) => entry.kind === "buffer") ?? [];
  const deferredCategories =
    breakdown?.categories.filter((entry) => entry.kind === "deferred") ?? [];
  const maxTokens = breakdown?.maxTokens ?? usage.maxTokens ?? null;
  const totalTokens = breakdown?.totalTokens ?? usage.usedTokens;
  const threshold = breakdown?.autoCompactThreshold ?? usage.autoCompactThreshold ?? null;
  const shareDenominator =
    maxTokens !== null && maxTokens > 0 ? maxTokens : Math.max(1, totalTokens);
  const freeTokens =
    maxTokens !== null && maxTokens > 0 ? Math.max(0, maxTokens - totalTokens) : null;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        aria-label={gt("{label}: {value}", { label, value: ariaValue })}
        render={
          <button
            type="button"
            className="group col-span-3 grid h-6 cursor-pointer grid-cols-subgrid items-center rounded-lg px-2.5 text-left outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {usedPercent !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {usedPercent > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : "bg-muted-foreground",
                )}
                style={{ width: `max(${usedPercent}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            "text-end font-medium tabular-nums",
            usedPercent === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : usedPercent === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </PopoverTrigger>
      <PopoverPopup side="left" align="end" sideOffset={14} width="md" padding="compact">
        <div className="flex flex-col gap-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-foreground">
                {gt("Context breakdown")}
              </span>
              {breakdown !== null ? (
                <Badge size="sm" variant={breakdown.accuracy === "exact" ? "success" : "secondary"}>
                  {breakdown.accuracy === "exact" ? gt("Exact") : gt("Estimated")}
                </Badge>
              ) : null}
            </div>
            <Button
              size="icon-micro"
              variant="ghost"
              disabled={loading}
              aria-label={gt("Refresh context breakdown")}
              onClick={loadBreakdown}
            >
              <RefreshCwIcon aria-hidden />
            </Button>
          </div>

          <div className="flex items-baseline justify-between gap-2 text-muted-foreground">
            <span className="font-medium text-foreground tabular-nums">
              {maxTokens !== null
                ? `${formatContextWindowTokens(totalTokens)} / ${formatContextWindowTokens(maxTokens)}`
                : formatContextWindowTokens(totalTokens)}
            </span>
            <span className="tabular-nums">
              {maxTokens !== null && maxTokens > 0
                ? gt("{used}% used", { used: Math.round((totalTokens / maxTokens) * 100) })
                : gt("{used} tokens", { used: totalTokens.toLocaleString(locale) })}
            </span>
          </div>

          {loading && breakdown === null ? (
            <p className="py-2 text-muted-foreground">{gt("Measuring context usage…")}</p>
          ) : failed && breakdown === null ? (
            <p className="py-2 text-muted-foreground">{gt("Could not load context breakdown.")}</p>
          ) : breakdown === null ? (
            <p className="py-2 text-muted-foreground">
              {gt("No context breakdown is available yet.")}
            </p>
          ) : (
            <>
              <div
                aria-hidden
                className="flex h-2 w-full overflow-hidden rounded-full bg-muted-foreground/20"
              >
                {usedCategories.map((category) => (
                  <div
                    key={categoryKey(category)}
                    className="h-full min-w-[2px] first:rounded-l-full last:rounded-r-full"
                    style={{
                      width: `${Math.max(0.5, (category.tokens / shareDenominator) * 100)}%`,
                      backgroundColor: CATEGORY_COLORS[category.id],
                    }}
                  />
                ))}
              </div>

              <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto pr-0.5">
                {usedCategories.map((category) => {
                  const key = categoryKey(category);
                  const hasItems = (category.items?.length ?? 0) > 0;
                  const expanded = expandedKeys.has(key);
                  const displayName = category.label ?? m(CATEGORY_LABELS[category.id]);
                  const share =
                    shareDenominator > 0 ? formatPercent(category.tokens / shareDenominator) : null;
                  return (
                    <div key={key} className="flex flex-col">
                      <button
                        type="button"
                        disabled={!hasItems}
                        onClick={() => hasItems && toggleExpanded(key)}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left",
                          hasItems
                            ? "cursor-pointer hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                            : "cursor-default",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden
                            className="size-2 shrink-0 rounded-xs"
                            style={{ backgroundColor: CATEGORY_COLORS[category.id] }}
                          />
                          <span className="truncate text-foreground">{displayName}</span>
                          {category.itemCount !== undefined && category.itemCount > 0 ? (
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                              ({category.itemCount})
                            </span>
                          ) : null}
                          {hasItems ? (
                            expanded ? (
                              <ChevronDownIcon
                                className="size-3 shrink-0 text-muted-foreground"
                                aria-hidden
                              />
                            ) : (
                              <ChevronRightIcon
                                className="size-3 shrink-0 text-muted-foreground"
                                aria-hidden
                              />
                            )
                          ) : null}
                        </span>
                        <span className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
                          <span className="font-medium text-foreground">
                            {formatBreakdownTokens(category.tokens, category.estimated)}
                          </span>
                          {share !== null ? (
                            <span className="w-10 text-end text-2xs text-muted-foreground">
                              {share}
                            </span>
                          ) : null}
                        </span>
                      </button>

                      {hasItems && expanded ? (
                        <ul className="mb-1 ml-4 flex flex-col gap-0.5 border-l border-border/60 pl-2.5">
                          {category.items?.map((item) => (
                            <li
                              key={`${item.name}:${item.detail ?? ""}`}
                              className="flex items-baseline justify-between gap-2 py-0.5 text-2xs"
                            >
                              <span className="flex min-w-0 items-baseline gap-1.5">
                                <span className="truncate text-foreground/90">{item.name}</span>
                                {item.detail ? (
                                  <span className="shrink-0 text-muted-foreground">
                                    {item.detail}
                                  </span>
                                ) : null}
                              </span>
                              <span className="shrink-0 text-muted-foreground tabular-nums">
                                {formatBreakdownTokens(item.tokens, category.estimated)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  );
                })}

                {bufferCategories.length > 0 || freeTokens !== null ? (
                  <div className="mt-1 border-t border-border/60 pt-1">
                    {bufferCategories.map((category) => (
                      <div
                        key={categoryKey(category)}
                        className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-muted-foreground"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden
                            className="size-2 shrink-0 rounded-xs opacity-50"
                            style={{ backgroundColor: CATEGORY_COLORS[category.id] }}
                          />
                          <span className="truncate">{m(CATEGORY_LABELS[category.id])}</span>
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatBreakdownTokens(category.tokens, category.estimated)}
                        </span>
                      </div>
                    ))}
                    {freeTokens !== null ? (
                      <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-muted-foreground">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden
                            className="size-2 shrink-0 rounded-xs bg-muted-foreground/25"
                          />
                          <span className="truncate">{gt("Free space")}</span>
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatContextWindowTokens(freeTokens)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {deferredCategories.length > 0 ? (
                  <div className="mt-1 border-t border-border/60 pt-1">
                    <div className="px-1.5 pb-0.5 text-2xs text-muted-foreground">
                      {gt("Deferred (not in window)")}
                    </div>
                    {deferredCategories.map((category) => (
                      <div
                        key={categoryKey(category)}
                        className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-muted-foreground"
                      >
                        <span className="truncate">
                          {category.label ?? m(CATEGORY_LABELS[category.id])}
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatBreakdownTokens(category.tokens, category.estimated)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {threshold !== null && threshold > 0 ? (
                <div className="text-2xs text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold, m)}
                </div>
              ) : null}

              {breakdown.accuracy === "estimated" ? (
                <p className="text-2xs leading-snug text-muted-foreground">
                  {gt(
                    "Estimated from local rules, skills, MCP schemas, and thread history; built-in prompts and full tool outputs are grouped under Built-in & other.",
                  )}
                </p>
              ) : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
