import {
  CommandId,
  globalIdleCompaction,
  IDLE_COMPACTION_DRIVERS,
  IDLE_COMPACTION_TEXT,
  isIdleCompactionDriver,
  isListedThreadLineage,
  MessageId,
  resolveIdleCompactionConfig,
  resolveProjectProviderInstanceEnabled,
  type ProviderInstanceId,
  type RunId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { idleCompactionWindow, maxIdleCompactionRecoveryAgeMs } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

function resolveInstanceDriver(
  current: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
): string {
  return Object.hasOwn(current.providerInstances, instanceId)
    ? (current.providerInstances[instanceId]?.driver ?? instanceId)
    : instanceId;
}

function hasBeforeCacheExpiresEnabled(current: ServerSettings): boolean {
  if (globalIdleCompaction(current) === "beforeCacheExpires") return true;
  for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
    if (!isIdleCompactionDriver(instance.driver)) continue;
    if (
      resolveIdleCompactionConfig(current, instanceId as ProviderInstanceId).mode ===
      "beforeCacheExpires"
    ) {
      return true;
    }
  }
  return false;
}

function idleCompactionSettingsFingerprint(current: ServerSettings): string {
  const instances = Object.entries(current.providerInstances)
    .filter(([, instance]) => isIdleCompactionDriver(instance.driver))
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([instanceId, instance]) => [
      instanceId,
      instance.driver,
      instance.enabled,
      resolveIdleCompactionConfig(current, instanceId as ProviderInstanceId),
    ]);
  const defaultDrivers = IDLE_COMPACTION_DRIVERS.map((driver) => [
    driver,
    resolveIdleCompactionConfig(current, driver as ProviderInstanceId),
  ]);
  return JSON.stringify({
    mode: globalIdleCompaction(current),
    delay: current.idleCompactionDelayMinutes,
    minTokens: current.idleCompactionMinTokens,
    defaultDrivers,
    instances,
  });
}

/**
 * Beta: when a run completes on a Claude, Codex, or Antigravity instance set to
 * compact before the cache expires, waits until its configured idle delay or
 * cache-expiry window and sends `/compact` as a visible T3 Code turn. Restores
 * waiting timers across server restarts and reschedules when settings change.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettingsService.ServerSettingsService;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId | null) {
      let runId = completedRunId;
      // Loops after the wait, startup discovery, or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const driver = resolveInstanceDriver(current, thread.providerInstanceId);
        const config = resolveIdleCompactionConfig(current, thread.providerInstanceId);
        if (
          !isIdleCompactionDriver(driver) ||
          config.mode !== "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: runId === null ? [] : [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        const latestDriver = resolveInstanceDriver(current, records.thread.providerInstanceId);
        const latestConfig = resolveIdleCompactionConfig(
          current,
          records.thread.providerInstanceId,
        );
        if (
          !isIdleCompactionDriver(latestDriver) ||
          latestConfig.mode !== "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        if (latestRun?.status !== "completed") return;
        // On startup recovery (runId === null) or a late update for an earlier run, retarget
        // to the latest completed run so its user message is loaded and verified.
        if (latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs, {
          delayMinutes: latestConfig.delayMinutes,
          minTokens: latestConfig.minTokens,
        });
        if (window?.runId !== runId) return;
        if (nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();

    const recoverPendingTimers = Effect.fn("IdleCompactionService.recoverPendingTimers")(
      function* (current: ServerSettings, options?: { readonly replaceExisting?: boolean }) {
        if (!hasBeforeCacheExpiresEnabled(current)) {
          if (options?.replaceExisting) {
            yield* FiberMap.clear(timers);
          }
          return;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const maxAgeMs = maxIdleCompactionRecoveryAgeMs(current);
        const activeThreads = yield* projections.listActiveThreads();
        if (options?.replaceExisting) {
          yield* FiberMap.clear(timers);
        }
        for (const entry of activeThreads) {
          if (!isListedThreadLineage(entry.lineage)) continue;
          if (entry.settledAt !== null || entry.settledOverride === "settled") continue;
          if (entry.snoozedUntil != null && DateTime.toEpochMillis(entry.snoozedUntil) > nowMs) {
            continue;
          }
          if (nowMs - DateTime.toEpochMillis(entry.updatedAt) > maxAgeMs) continue;
          if (!options?.replaceExisting && (yield* FiberMap.has(timers, entry.id))) continue;
          yield* FiberMap.run(timers, entry.id, compactWhenDue(entry.id, null));
        }
      },
      (effect) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("idle compaction startup recovery skipped", { cause }),
          ),
        ),
    );

    const initialSettings = yield* settings.getSettings;
    let lastFingerprint = idleCompactionSettingsFingerprint(initialSettings);

    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
    yield* forkParked(
      Stream.runForEach(settings.streamChanges, (nextSettings) => {
        const nextFingerprint = idleCompactionSettingsFingerprint(nextSettings);
        if (nextFingerprint === lastFingerprint) return Effect.void;
        lastFingerprint = nextFingerprint;
        return recoverPendingTimers(nextSettings, { replaceExisting: true });
      }),
    );
    yield* forkParked(recoverPendingTimers(initialSettings));
  });
  return { start };
});
