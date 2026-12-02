import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  OrchestrationV2OptimizePromptError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type ServerSettings,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  extractRecentConversationContext,
  isAntigravityProviderInstance,
  isLatestCompletedRun,
  layer as promptAssistantLayer,
  layerAntigravityPromptSuggestionWorker,
  PromptAssistantService,
} from "./PromptAssistantService.ts";

const now = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_1 = RunId.make("run-1");
const RUN_2 = RunId.make("run-2");
const ANTIGRAVITY_INSTANCE = ProviderInstanceId.make("antigravity");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");

function makeMessage(
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  overrides?: Partial<OrchestrationV2ConversationMessage>,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId: THREAD_ID,
    runId: RUN_1,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: "web",
    ...overrides,
  } as OrchestrationV2ConversationMessage;
}

function makeRun(
  id: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  overrides?: Partial<OrchestrationV2Run>,
): OrchestrationV2Run {
  return {
    id,
    threadId: THREAD_ID,
    ordinal,
    status,
    providerInstanceId: ANTIGRAVITY_INSTANCE,
    modelSelection: { instanceId: ANTIGRAVITY_INSTANCE, model: "gemini-2.5-pro" },
    startedAt: now,
    completedAt: status === "completed" ? now : null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as OrchestrationV2Run;
}

function makeThread(overrides?: Partial<OrchestrationV2AppThread>): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Fix auth",
    providerInstanceId: ANTIGRAVITY_INSTANCE,
    modelSelection: { instanceId: ANTIGRAVITY_INSTANCE, model: "gemini-2.5-pro" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { kind: "root" },
    forkedFrom: null,
    deletedAt: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as OrchestrationV2AppThread;
}

function makeProvider(instanceId: ProviderInstanceId, driver: string): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    supportsTextGeneration: true,
  } as unknown as ServerProvider;
}

it("extractRecentConversationContext filters ineligible messages and preserves recent turns", () => {
  const messages = [
    makeMessage("m-1", "user", "First question"),
    makeMessage("m-2", "assistant", "First answer"),
    makeMessage("m-3", "user", "   "),
    makeMessage("m-4", "user", "Delegated wake", {
      delegatedCompletion: { sourceThreadId: ThreadId.make("child-1") } as never,
    }),
    makeMessage("m-5", "assistant", "Still streaming", { streaming: true }),
    makeMessage("m-6", "user", "Second question"),
    makeMessage("m-7", "assistant", "Second answer"),
  ];

  const transcript = extractRecentConversationContext(messages, { maxMessages: 2 });
  assert.strictEqual(transcript, "User:\nSecond question\n\nAssistant:\nSecond answer");
});

it("extractRecentConversationContext bounds long assistant replies keeping opening and closing text", () => {
  const longReply = `OPENING_CONTEXT ${"x".repeat(500)} CLOSING_NEXT_STEP`;
  const transcript = extractRecentConversationContext(
    [makeMessage("m-1", "assistant", longReply)],
    { maxMessageChars: 120, maxTotalChars: 300 },
  );
  assert.isTrue(transcript.includes("OPENING_CONTEXT"));
  assert.isTrue(transcript.includes("CLOSING_NEXT_STEP"));
  assert.isTrue(transcript.includes("[...]"));
});

it("isAntigravityProviderInstance checks provider snapshots, configured instances, and default id", () => {
  const customId = ProviderInstanceId.make("ag-work");
  assert.isTrue(
    isAntigravityProviderInstance(customId, { providerInstances: {} }, [
      makeProvider(customId, "antigravity"),
    ]),
  );
  assert.isTrue(
    isAntigravityProviderInstance(
      customId,
      {
        providerInstances: {
          [customId]: { driver: ProviderDriverKind.make("antigravity"), config: {} },
        },
      },
      [],
    ),
  );
  assert.isTrue(isAntigravityProviderInstance(ANTIGRAVITY_INSTANCE, { providerInstances: {} }, []));
  assert.isFalse(
    isAntigravityProviderInstance(CODEX_INSTANCE, { providerInstances: {} }, [
      makeProvider(CODEX_INSTANCE, "codex"),
    ]),
  );
});

it("isLatestCompletedRun ignores pre-start steer cancellations and rejects superseded runs", () => {
  const completed = makeRun(RUN_1, 1, "completed");
  const cancelledSteer = makeRun(RUN_2, 2, "cancelled", { startedAt: null });
  assert.isTrue(isLatestCompletedRun([completed, cancelledSteer], RUN_1));

  const newerRunning = makeRun(RUN_2, 2, "running");
  assert.isFalse(isLatestCompletedRun([completed, newerRunning], RUN_1));

  const failed = makeRun(RUN_1, 1, "failed");
  assert.isFalse(isLatestCompletedRun([failed], RUN_1));
});

interface HarnessOptions {
  readonly settings?: Partial<ServerSettings>;
  readonly getSettings?: () => ServerSettings;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly thread?: OrchestrationV2AppThread;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly getRuns?: () => ReadonlyArray<OrchestrationV2Run>;
  readonly onGenerateOptimization?: TextGeneration.TextGeneration["Service"]["generatePromptOptimization"];
  readonly onGenerateSuggestion?: TextGeneration.TextGeneration["Service"]["generatePromptSuggestion"];
}

function makeHarness(options: HarnessOptions = {}) {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    ...options.settings,
  };
  const providers = options.providers ?? [
    makeProvider(CODEX_INSTANCE, "codex"),
    makeProvider(CLAUDE_INSTANCE, "claudeAgent"),
    makeProvider(ANTIGRAVITY_INSTANCE, "antigravity"),
  ];
  const storedSuggestions: Array<{ threadId: ThreadId; runId: RunId; text: string }> = [];
  const optimizationCalls: Array<TextGeneration.PromptOptimizationGenerationInput> = [];
  const suggestionCalls: Array<TextGeneration.PromptSuggestionGenerationInput> = [];

  const thread = options.thread ?? makeThread();
  const messages = options.messages ?? [
    makeMessage("m-1", "user", "帮我修一下登录 token 校验"),
    makeMessage("m-2", "assistant", "已修复 token 过期检查，建议补跑 auth 单测。"),
  ];
  const defaultRuns = options.runs ?? [makeRun(RUN_1, 1, "completed")];

  const layer = promptAssistantLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () =>
            Effect.sync(() => ({
              thread,
              messages,
              runs: options.getRuns ? options.getRuns() : defaultRuns,
            })) as never,
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              id: PROJECT_ID,
              title: "T3 Code",
              workspaceRoot: process.cwd(),
            } as never),
        }),
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.sync(() => (options.getSettings ? options.getSettings() : settings)),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          setPromptSuggestion: (input) =>
            Effect.sync(() => {
              storedSuggestions.push(input);
            }),
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generatePromptOptimization: (input) => {
            optimizationCalls.push(input);
            return options.onGenerateOptimization
              ? options.onGenerateOptimization(input)
              : Effect.succeed({ prompt: `Optimized: ${input.prompt}` });
          },
          generatePromptSuggestion: (input) => {
            suggestionCalls.push(input);
            return options.onGenerateSuggestion
              ? options.onGenerateSuggestion(input)
              : Effect.succeed({ suggestion: "补跑 auth 单测" });
          },
        }),
      ),
    ),
  );

  return { layer, storedSuggestions, optimizationCalls, suggestionCalls };
}

it.effect(
  "optimizePrompt reuses textGenerationModelSelection by default and passes thread context",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

      const result = yield* service.optimizePrompt({
        prompt: "帮我补一下测试",
        threadId: THREAD_ID,
      });

      assert.strictEqual(result.prompt, "Optimized: 帮我补一下测试");
      assert.strictEqual(harness.optimizationCalls.length, 1);
      const call = harness.optimizationCalls[0]!;
      assert.deepStrictEqual(
        call.modelSelection,
        DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      );
      assert.strictEqual(call.projectTitle, "T3 Code");
      assert.isTrue(call.conversation?.includes("已修复 token 过期检查"));
    }),
);

it.effect("optimizePrompt uses dedicated promptAssistantModelSelection when configured", () =>
  Effect.gen(function* () {
    const dedicated = { instanceId: CLAUDE_INSTANCE, model: "claude-haiku-4-5" };
    const harness = makeHarness({
      settings: { promptAssistantModelSelection: dedicated },
    });
    const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

    yield* service.optimizePrompt({ prompt: "refactor parser" });

    assert.strictEqual(harness.optimizationCalls.length, 1);
    assert.deepStrictEqual(harness.optimizationCalls[0]!.modelSelection, dedicated);
  }),
);

it.effect("optimizePrompt skips model invocation for whitespace-only input", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

    const result = yield* service.optimizePrompt({ prompt: "   \n  " });
    assert.strictEqual(result.prompt, "   \n  ");
    assert.strictEqual(harness.optimizationCalls.length, 0);
  }),
);

it.effect("optimizePrompt fails cleanly when model returns empty text or TextGenerationError", () =>
  Effect.gen(function* () {
    const emptyHarness = makeHarness({
      onGenerateOptimization: () => Effect.succeed({ prompt: "   " }),
    });
    const emptyService = yield* PromptAssistantService.pipe(Effect.provide(emptyHarness.layer));
    const emptyFailure = yield* emptyService
      .optimizePrompt({ prompt: "fix bug" })
      .pipe(Effect.flip);
    assert.instanceOf(emptyFailure, OrchestrationV2OptimizePromptError);
    assert.strictEqual(emptyFailure.message, "The model returned an empty prompt.");

    const errorHarness = makeHarness({
      onGenerateOptimization: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generatePromptOptimization",
            detail: "line 1\nProvider quota exceeded",
          }),
        ),
    });
    const errorService = yield* PromptAssistantService.pipe(Effect.provide(errorHarness.layer));
    const textGenFailure = yield* errorService
      .optimizePrompt({ prompt: "fix bug" })
      .pipe(Effect.flip);
    assert.instanceOf(textGenFailure, OrchestrationV2OptimizePromptError);
    assert.strictEqual(textGenFailure.message, "Provider quota exceeded");
  }),
);

it.effect(
  "generateAntigravityPromptSuggestion stores suggestion for Antigravity when Labs flag is enabled",
  () =>
    Effect.gen(function* () {
      const dedicated = { instanceId: CLAUDE_INSTANCE, model: "claude-haiku-4-5" };
      const harness = makeHarness({
        settings: {
          promptSuggestionsEnabled: true,
          promptAssistantModelSelection: dedicated,
        },
      });
      const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

      yield* service.generateAntigravityPromptSuggestion({
        threadId: THREAD_ID,
        runId: RUN_1,
        providerInstanceId: ANTIGRAVITY_INSTANCE,
      });

      assert.strictEqual(harness.suggestionCalls.length, 1);
      assert.deepStrictEqual(harness.suggestionCalls[0]!.modelSelection, dedicated);
      assert.deepStrictEqual(harness.storedSuggestions, [
        { threadId: THREAD_ID, runId: RUN_1, text: "补跑 auth 单测" },
      ]);
    }),
);

it.effect(
  "generateAntigravityPromptSuggestion skips when disabled, non-Antigravity, or delegated thread",
  () =>
    Effect.gen(function* () {
      const disabledHarness = makeHarness({
        settings: { promptSuggestionsEnabled: false },
      });
      const disabledService = yield* PromptAssistantService.pipe(
        Effect.provide(disabledHarness.layer),
      );
      yield* disabledService.generateAntigravityPromptSuggestion({
        threadId: THREAD_ID,
        runId: RUN_1,
        providerInstanceId: ANTIGRAVITY_INSTANCE,
      });
      assert.strictEqual(disabledHarness.suggestionCalls.length, 0);

      const codexHarness = makeHarness({
        settings: { promptSuggestionsEnabled: true },
      });
      const codexService = yield* PromptAssistantService.pipe(Effect.provide(codexHarness.layer));
      yield* codexService.generateAntigravityPromptSuggestion({
        threadId: THREAD_ID,
        runId: RUN_1,
        providerInstanceId: CODEX_INSTANCE,
      });
      assert.strictEqual(codexHarness.suggestionCalls.length, 0);

      const delegatedHarness = makeHarness({
        settings: { promptSuggestionsEnabled: true },
        thread: makeThread({
          lineage: {
            relationshipToParent: "subagent",
            parentThreadId: ThreadId.make("parent-1"),
            rootThreadId: ThreadId.make("parent-1"),
          } as never,
        }),
      });
      const delegatedService = yield* PromptAssistantService.pipe(
        Effect.provide(delegatedHarness.layer),
      );
      yield* delegatedService.generateAntigravityPromptSuggestion({
        threadId: THREAD_ID,
        runId: RUN_1,
        providerInstanceId: ANTIGRAVITY_INSTANCE,
      });
      assert.strictEqual(delegatedHarness.suggestionCalls.length, 0);
    }),
);

it.effect(
  "generateAntigravityPromptSuggestion discards stale suggestion if a newer run starts mid-generation",
  () =>
    Effect.gen(function* () {
      let currentRuns: ReadonlyArray<OrchestrationV2Run> = [makeRun(RUN_1, 1, "completed")];
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = makeHarness({
        settings: { promptSuggestionsEnabled: true },
        getRuns: () => currentRuns,
        onGenerateSuggestion: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ suggestion: "stale suggestion" }),
          ),
      });
      const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

      const fiber = yield* Effect.forkChild(
        service.generateAntigravityPromptSuggestion({
          threadId: THREAD_ID,
          runId: RUN_1,
          providerInstanceId: ANTIGRAVITY_INSTANCE,
        }),
      );

      yield* Deferred.await(started);
      currentRuns = [makeRun(RUN_1, 1, "completed"), makeRun(RUN_2, 2, "running")];
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(fiber);

      assert.strictEqual(harness.storedSuggestions.length, 0);
    }),
);

it.effect(
  "layerAntigravityPromptSuggestionWorker triggers on completed runs and cancels on new run.created",
  () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const calls = yield* Ref.make<Array<RunId>>([]);

      const workerLayer = layerAntigravityPromptSuggestionWorker.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
            Layer.mock(PromptAssistantService)({
              generateAntigravityPromptSuggestion: (input) =>
                Ref.update(calls, (current) => [...current, input.runId]).pipe(
                  Effect.andThen(Deferred.succeed(started, undefined)),
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
                  ),
                ),
            }),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(workerLayer);
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId: THREAD_ID,
            payload: makeRun(RUN_1, 1, "completed"),
          } as OrchestrationV2DomainEvent);
          yield* Deferred.await(started);

          yield* Queue.offer(events, {
            type: "run.created",
            threadId: THREAD_ID,
            payload: makeRun(RUN_2, 2, "running"),
          } as OrchestrationV2DomainEvent);
          yield* Deferred.await(interrupted);

          assert.deepStrictEqual(yield* Ref.get(calls), [RUN_1]);
        }),
      );
    }),
);

it.effect("optimizePrompt rejects prompts exceeding 40,000 characters without truncating", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

    const failure = yield* service.optimizePrompt({ prompt: "a".repeat(40_001) }).pipe(Effect.flip);

    assert.instanceOf(failure, OrchestrationV2OptimizePromptError);
    assert.isTrue(failure.message.includes("40,000"));
    assert.strictEqual(harness.optimizationCalls.length, 0);
  }),
);

it.effect(
  "generateAntigravityPromptSuggestion discards suggestion if Labs flag is disabled mid-generation",
  () =>
    Effect.gen(function* () {
      let enabled = true;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = makeHarness({
        getSettings: () => ({
          ...DEFAULT_SERVER_SETTINGS,
          promptSuggestionsEnabled: enabled,
        }),
        onGenerateSuggestion: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ suggestion: "should be discarded" }),
          ),
      });
      const service = yield* PromptAssistantService.pipe(Effect.provide(harness.layer));

      const fiber = yield* Effect.forkChild(
        service.generateAntigravityPromptSuggestion({
          threadId: THREAD_ID,
          runId: RUN_1,
          providerInstanceId: ANTIGRAVITY_INSTANCE,
        }),
      );

      yield* Deferred.await(started);
      enabled = false;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(fiber);

      assert.strictEqual(harness.storedSuggestions.length, 0);
    }),
);

it.effect(
  "layerAntigravityPromptSuggestionWorker deduplicates duplicate completed run.updated events and ignores pre-start steer cancellations",
  () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const interrupted = yield* Ref.make(false);
      const calls = yield* Ref.make<Array<RunId>>([]);

      const workerLayer = layerAntigravityPromptSuggestionWorker.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
            Layer.mock(PromptAssistantService)({
              generateAntigravityPromptSuggestion: (input) =>
                Ref.update(calls, (current) => [...current, input.runId]).pipe(
                  Effect.andThen(Deferred.succeed(started, undefined)),
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(Deferred.succeed(completed, undefined)),
                  Effect.asVoid,
                  Effect.onInterrupt(() => Ref.set(interrupted, true)),
                ),
            }),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(workerLayer);
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId: THREAD_ID,
            payload: makeRun(RUN_1, 1, "completed"),
          } as OrchestrationV2DomainEvent);
          yield* Deferred.await(started);

          // Duplicate completed metadata update for the same run must not restart generation.
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId: THREAD_ID,
            payload: makeRun(RUN_1, 1, "completed"),
          } as OrchestrationV2DomainEvent);

          // Pre-start steer cancellation for another queued run must not interrupt RUN_1's suggestion.
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId: THREAD_ID,
            payload: makeRun(RUN_2, 2, "cancelled", { startedAt: null }),
          } as OrchestrationV2DomainEvent);

          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(completed);

          assert.strictEqual(yield* Ref.get(interrupted), false);
          assert.deepStrictEqual(yield* Ref.get(calls), [RUN_1]);
        }),
      );
    }),
);
