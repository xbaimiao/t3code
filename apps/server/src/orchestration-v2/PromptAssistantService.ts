import {
  defaultInstanceIdForDriver,
  isDelegatedAppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2OptimizePromptInput,
  type OrchestrationV2OptimizePromptResult,
  OrchestrationV2OptimizePromptError,
  type OrchestrationV2Run,
  type ProjectId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  TextGenerationError,
  type ThreadId,
} from "@t3tools/contracts";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolvePromptAssistantModelSelection } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(ANTIGRAVITY_DRIVER);

const DEFAULT_MAX_RECENT_MESSAGES = 6;
const DEFAULT_MAX_MESSAGE_CHARS = 2_000;
const DEFAULT_MAX_TOTAL_CHARS = 10_000;
const MAX_OPTIMIZE_PROMPT_CHARS = 40_000;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_TRACKED_TRIGGERED_THREADS = 1_024;

const isTextGenerationError = Schema.is(TextGenerationError);
const isOptimizePromptError = Schema.is(OrchestrationV2OptimizePromptError);

function sliceSafePrefix(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const last = value.charCodeAt(maxChars - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
}

function sliceSafeSuffix(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const start = value.length - maxChars;
  const first = value.charCodeAt(start);
  return value.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

function boundMessageText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // Keep both the opening context and closing summary/next steps of long replies.
  const marker = "\n[...]\n";
  const budget = Math.max(40, maxChars - marker.length);
  const headChars = Math.floor(budget * 0.4);
  const tailChars = budget - headChars;
  return `${sliceSafePrefix(text, headChars).trimEnd()}${marker}${sliceSafeSuffix(text, tailChars).trimStart()}`;
}

/** Formats the most recent completed user/assistant turns into a bounded transcript for prompt assistance. */
export function extractRecentConversationContext(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  options?: {
    readonly maxMessages?: number;
    readonly maxMessageChars?: number;
    readonly maxTotalChars?: number;
  },
): string {
  const maxMessages = options?.maxMessages ?? DEFAULT_MAX_RECENT_MESSAGES;
  const maxMessageChars = options?.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  const maxTotalChars = options?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;

  const eligible = messages.filter((message) => {
    if (message.streaming) return false;
    if (message.role !== "user" && message.role !== "assistant") return false;
    if (message.delegatedCompletion !== undefined || message.notification !== undefined) {
      return false;
    }
    const text = message.text.trim();
    if (text.length === 0) return false;
    if (message.role === "user" && isAttachmentOnlyBootstrapPrompt(text)) return false;
    return true;
  });

  const recent = eligible.slice(-maxMessages);
  const formattedReversed: Array<string> = [];
  let totalChars = 0;

  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const message = recent[index]!;
    const label = message.role === "user" ? "User" : "Assistant";
    const body = boundMessageText(message.text.trim(), maxMessageChars);
    const entry = `${label}:\n${body}`;
    const separatorChars = formattedReversed.length > 0 ? 2 : 0;
    if (totalChars + separatorChars + entry.length > maxTotalChars) {
      if (formattedReversed.length === 0) {
        const remaining = Math.max(40, maxTotalChars - label.length - 2);
        formattedReversed.push(`${label}:\n${boundMessageText(message.text.trim(), remaining)}`);
      }
      break;
    }
    formattedReversed.push(entry);
    totalChars += separatorChars + entry.length;
  }

  return formattedReversed.reverse().join("\n\n");
}

export function isAntigravityProviderInstance(
  providerInstanceId: ProviderInstanceId,
  settings: Pick<ServerSettings, "providerInstances">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
): boolean {
  const snapshot = providers.find((provider) => provider.instanceId === providerInstanceId);
  if (snapshot !== undefined) return snapshot.driver === ANTIGRAVITY_DRIVER;
  const configured = settings.providerInstances[providerInstanceId];
  if (configured !== undefined) return configured.driver === ANTIGRAVITY_DRIVER;
  return providerInstanceId === ANTIGRAVITY_DEFAULT_INSTANCE_ID;
}

/** True when `runId` is still the thread's latest executed completed run (ignoring pre-start steer cancellations). */
export function isLatestCompletedRun(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt">>,
  runId: RunId,
): boolean {
  let latestExecuted: Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt"> | null =
    null;
  for (const run of runs) {
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latestExecuted === null || run.ordinal > latestExecuted.ordinal) {
      latestExecuted = run;
    }
  }
  return (
    latestExecuted !== null && latestExecuted.id === runId && latestExecuted.status === "completed"
  );
}

function optimizeErrorMessage(cause: unknown): string {
  if (isTextGenerationError(cause)) {
    const lines = cause.detail
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const detail = lines.at(-1);
    if (detail) {
      return detail.length <= MAX_ERROR_MESSAGE_LENGTH
        ? detail
        : `${sliceSafePrefix(detail, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
    }
  }
  return "Prompt optimization failed.";
}

export interface PromptAssistantServiceShape {
  readonly optimizePrompt: (
    input: OrchestrationV2OptimizePromptInput,
  ) => Effect.Effect<OrchestrationV2OptimizePromptResult, OrchestrationV2OptimizePromptError>;
  readonly generateAntigravityPromptSuggestion: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly providerInstanceId: ProviderInstanceId;
  }) => Effect.Effect<void>;
}

export class PromptAssistantService extends Context.Service<
  PromptAssistantService,
  PromptAssistantServiceShape
>()("t3/orchestration-v2/PromptAssistantService") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const fileSystem = yield* FileSystem.FileSystem;

  const optimizePrompt: PromptAssistantServiceShape["optimizePrompt"] = Effect.fn(
    "PromptAssistantService.optimizePrompt",
  )(
    function* (input) {
      if (input.prompt.trim().length === 0) {
        return { prompt: input.prompt };
      }
      if (input.prompt.length > MAX_OPTIMIZE_PROMPT_CHARS) {
        return yield* new OrchestrationV2OptimizePromptError({
          message: "Prompt is too long to optimize (maximum 40,000 characters).",
        });
      }

      const threadRecords =
        input.threadId === undefined
          ? null
          : yield* projections
              .getThreadRecords(input.threadId, ["messages"], {
                messageRoles: ["user", "assistant"],
              })
              .pipe(Effect.orElseSucceed(() => null));

      const projectId: ProjectId | null =
        threadRecords?.thread.projectId ?? input.projectId ?? null;
      const project =
        projectId === null
          ? Option.none()
          : yield* projects.get(projectId).pipe(Effect.orElseSucceed(() => Option.none()));

      const rawSettings = yield* serverSettings.getSettings;
      const effectiveSettings =
        projectId === null ? rawSettings : resolveProjectSettings(rawSettings, projectId).settings;
      const providers = yield* providerRegistry.getProviders;
      const modelSelection = resolvePromptAssistantModelSelection(
        effectiveSettings,
        providers,
        projectId,
      );

      const conversation =
        threadRecords === null
          ? undefined
          : extractRecentConversationContext(threadRecords.messages, {
              maxMessages: 6,
              maxMessageChars: 1_500,
              maxTotalChars: 8_000,
            }) || undefined;

      // Run in an isolated temp dir so agent-backed text generators never scan or edit the checkout.
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-prompt-optimize-" });
      const generated = yield* textGeneration.generatePromptOptimization({
        cwd,
        prompt: input.prompt,
        ...(conversation === undefined ? {} : { conversation }),
        ...(Option.isSome(project) ? { projectTitle: project.value.title } : {}),
        modelSelection,
        projectId,
      });
      const optimized = generated.prompt.trim();
      if (optimized.length === 0) {
        return yield* new OrchestrationV2OptimizePromptError({
          message: "The model returned an empty prompt.",
        });
      }
      return { prompt: optimized };
    },
    Effect.scoped,
    Effect.catchIf(
      (cause) => !isOptimizePromptError(cause),
      (cause) =>
        Effect.fail(
          new OrchestrationV2OptimizePromptError({
            message: optimizeErrorMessage(cause),
            cause,
          }),
        ),
    ),
  );

  const generateAntigravityPromptSuggestion: PromptAssistantServiceShape["generateAntigravityPromptSuggestion"] =
    Effect.fn("PromptAssistantService.generateAntigravityPromptSuggestion")(
      function* (input) {
        const rawSettings = yield* serverSettings.getSettings;
        if (!rawSettings.promptSuggestionsEnabled) return;

        const providers = yield* providerRegistry.getProviders;
        if (!isAntigravityProviderInstance(input.providerInstanceId, rawSettings, providers)) {
          return;
        }

        const records = yield* projections
          .getThreadRecords(input.threadId, ["messages", "runs"], {
            messageRoles: ["user", "assistant"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (records === null) return;
        const { thread, messages, runs } = records;
        if (
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          isDelegatedAppThread(thread) ||
          !isLatestCompletedRun(runs, input.runId)
        ) {
          return;
        }

        const conversation = extractRecentConversationContext(messages);
        if (conversation.length === 0) return;

        const project = yield* projects
          .get(thread.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const effectiveSettings = resolveProjectSettings(rawSettings, thread.projectId).settings;
        const modelSelection = resolvePromptAssistantModelSelection(
          effectiveSettings,
          providers,
          thread.projectId,
        );

        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-prompt-suggestion-",
        });
        const generated = yield* textGeneration.generatePromptSuggestion({
          cwd,
          conversation,
          ...(Option.isSome(project) ? { projectTitle: project.value.title } : {}),
          modelSelection,
          projectId: thread.projectId,
        });
        const suggestion = generated.suggestion.trim();
        if (suggestion.length === 0) return;

        // Re-check before publishing so disabling the flag, a newer turn, or deletion never shows a stale suggestion.
        const latestSettings = yield* serverSettings.getSettings;
        if (!latestSettings.promptSuggestionsEnabled) return;
        const latest = yield* projections
          .getThreadRecords(input.threadId, ["runs"])
          .pipe(Effect.orElseSucceed(() => null));
        if (
          latest === null ||
          latest.thread.deletedAt !== null ||
          latest.thread.archivedAt !== null ||
          !isLatestCompletedRun(latest.runs, input.runId)
        ) {
          return;
        }

        yield* providerSessions.setPromptSuggestion({
          threadId: input.threadId,
          runId: input.runId,
          text: suggestion,
        });
      },
      Effect.scoped,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logDebug("orchestration-v2.antigravity-prompt-suggestion-failed", { cause }),
      ),
    );

  return PromptAssistantService.of({
    optimizePrompt,
    generateAntigravityPromptSuggestion,
  });
});

export const layer = Layer.effect(PromptAssistantService, make);

export const layerAntigravityPromptSuggestionWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const assistant = yield* PromptAssistantService;
    // Keyed by thread so a newer run cancels any in-flight suggestion for an older turn.
    const fibers = yield* FiberMap.make<ThreadId>();
    const lastTriggeredRunByThread = new Map<ThreadId, RunId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (
          event.type === "run.created" ||
          event.type === "thread.deleted" ||
          event.type === "thread.archived" ||
          (event.type === "run.updated" &&
            event.payload.status !== "completed" &&
            !(event.payload.status === "cancelled" && event.payload.startedAt === null))
        ) {
          lastTriggeredRunByThread.delete(event.threadId);
          return FiberMap.remove(fibers, event.threadId);
        }
        if (event.type === "run.updated" && event.payload.status === "completed") {
          // Completed parent runs can emit later metadata updates; trigger at most once per run.
          if (lastTriggeredRunByThread.get(event.threadId) === event.payload.id) {
            return Effect.void;
          }
          lastTriggeredRunByThread.delete(event.threadId);
          lastTriggeredRunByThread.set(event.threadId, event.payload.id);
          while (lastTriggeredRunByThread.size > MAX_TRACKED_TRIGGERED_THREADS) {
            const oldest = lastTriggeredRunByThread.keys().next().value;
            if (oldest === undefined) break;
            lastTriggeredRunByThread.delete(oldest);
          }
          return assistant
            .generateAntigravityPromptSuggestion({
              threadId: event.threadId,
              runId: event.payload.id,
              providerInstanceId: event.payload.providerInstanceId,
            })
            .pipe(FiberMap.run(fibers, event.threadId));
        }
        return Effect.void;
      }),
    );
  }),
);
