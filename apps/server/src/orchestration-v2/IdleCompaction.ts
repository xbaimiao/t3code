import {
  DEFAULT_IDLE_COMPACTION_FALLBACK_DELAY_MINUTES,
  DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  isIdleCompactionDriver,
  isListedThreadLineage,
  resolveIdleCompactionDelayMinutes,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

const MINUTE_MS = 60_000;
// Start this long before Claude's reported prompt cache expires: enough for the session
// to resume and send the compaction while the cache is still warm.
const LEAD_MS = 2 * MINUTE_MS;
// Grace window after a delay-based target time so a short restart around the deadline
// still compacts, while stale threads from hours or days ago are skipped on boot.
export const CUSTOM_DELAY_GRACE_MS = 2 * MINUTE_MS;
const CLAUDE_MAX_CACHE_TTL_MS = 60 * MINUTE_MS;
const RECOVERY_SAFETY_MARGIN_MS = 5 * MINUTE_MS;

export interface IdleCompactionWindowOptions {
  readonly delayMinutes?: number | null | undefined;
  readonly minTokens?: number | undefined;
}

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

/**
 * Maximum age of a thread's `updatedAt` that could still have an active compaction
 * window after a server restart.
 */
export function maxIdleCompactionRecoveryAgeMs(
  settings: Pick<ServerSettings, "providerInstances" | "idleCompactionDelayMinutes">,
): number {
  let maxDelayMs =
    (settings.idleCompactionDelayMinutes ?? DEFAULT_IDLE_COMPACTION_FALLBACK_DELAY_MINUTES) *
    MINUTE_MS;
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    if (!isIdleCompactionDriver(instance.driver)) continue;
    const delayMinutes = resolveIdleCompactionDelayMinutes(
      settings,
      instanceId as ProviderInstanceId,
    );
    if (delayMinutes !== null) {
      maxDelayMs = Math.max(maxDelayMs, delayMinutes * MINUTE_MS);
    }
  }
  return (
    Math.max(CLAUDE_MAX_CACHE_TTL_MS, maxDelayMs + CUSTOM_DELAY_GRACE_MS) +
    RECOVERY_SAFETY_MARGIN_MS
  );
}

/**
 * When an idle Claude, Codex, or Antigravity thread should compact, or null when it
 * should not. Uses a custom delay from `latestRun.completedAt` when configured;
 * otherwise uses Claude's reported `promptCacheExpiresAt` (minus `LEAD_MS`) or a
 * 4-minute fallback for Codex and Antigravity.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  options?: IdleCompactionWindowOptions,
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this eligible session.
  if (
    !isIdleCompactionDriver(providerThread?.driver) ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  // Claude and Codex store token counts on providerTurns; Antigravity (ACP) stores them on providerThread.contextUsage.
  const usedTokens = usages[0]?.usedTokens ?? providerThread.contextUsage?.usedTokens ?? 0;
  const minTokens = options?.minTokens ?? DEFAULT_IDLE_COMPACTION_MIN_TOKENS;
  if (minTokens > 0 && usedTokens < minTokens) return null;

  const customDelayMinutes = options?.delayMinutes ?? null;
  if (customDelayMinutes !== null) {
    const completedAtMs = DateTime.toEpochMillis(latestRun.completedAt);
    const startMs = completedAtMs + customDelayMinutes * MINUTE_MS;
    const endMs = startMs + CUSTOM_DELAY_GRACE_MS;
    if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
    return { runId: latestRun.id, startMs, endMs };
  }

  if (providerThread.driver === "claudeAgent") {
    // A request served fully from cache creates no cache entry and reports no
    // TTL, but it still refreshes the cache. Treat it as unknown and skip.
    const expiresAt = usages[0]?.promptCacheExpiresAt;
    const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
    if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
    return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
  }

  // Codex and Antigravity do not report promptCacheExpiresAt, so Auto uses the fallback delay.
  const completedAtMs = DateTime.toEpochMillis(latestRun.completedAt);
  const startMs = completedAtMs + DEFAULT_IDLE_COMPACTION_FALLBACK_DELAY_MINUTES * MINUTE_MS;
  const endMs = startMs + CUSTOM_DELAY_GRACE_MS;
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: latestRun.id, startMs, endMs };
}
