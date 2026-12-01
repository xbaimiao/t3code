import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { mapClaudeContextUsageBreakdown } from "./claudeContextUsageBreakdown.ts";
import {
  buildEstimatedContextUsageBreakdown,
  estimateTextTokens,
  extractSkillFrontmatterSummary,
  getThreadContextUsageBreakdown,
} from "./ContextUsageBreakdown.ts";
import type { ProviderSessionManagerV2Shape } from "./ProviderSessionManager.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it("estimates mixed CJK and English text tokens reasonably", () => {
  expect(estimateTextTokens("")).toBe(0);
  const english = estimateTextTokens("hello world this is a test prompt for context estimation");
  const chinese = estimateTextTokens("你好世界，这是一段用于测试中文上下文估算的提示词文本");
  expect(english).toBeGreaterThan(10);
  expect(chinese).toBeGreaterThan(10);
});

it("extracts skill name and description from YAML frontmatter", () => {
  const summary = extractSkillFrontmatterSummary(
    ["---", "name: my-skill", 'description: "Helps diagnose server latency"', "---", "# Body"].join(
      "\n",
    ),
    "fallback-dir",
  );
  expect(summary.name).toBe("my-skill");
  expect(summary.summaryText).toContain("my-skill");
  expect(summary.summaryText).toContain("Helps diagnose server latency");
});

it("maps Claude SDK getContextUsage response into exact breakdown categories and items", () => {
  const response: SDKControlGetContextUsageResponse = {
    categories: [
      { id: "system_prompt", name: "System prompt", tokens: 3_200, color: "#fff", kind: "used" },
      { id: "mcp_tools", name: "MCP tools", tokens: 4_800, color: "#fff", kind: "used" },
      {
        id: "mcp_tools_deferred",
        name: "MCP tools (deferred)",
        tokens: 9_000,
        color: "#fff",
        kind: "deferred",
        isDeferred: true,
      },
      { id: "skills", name: "Skills", tokens: 1_500, color: "#fff", kind: "used" },
      { id: "memory_files", name: "Memory files", tokens: 2_100, color: "#fff", kind: "used" },
      { id: "messages", name: "Messages", tokens: 18_400, color: "#fff", kind: "used" },
      {
        id: "autocompact_buffer",
        name: "Autocompact buffer",
        tokens: 33_000,
        color: "#fff",
        kind: "buffer",
      },
      { id: "free_space", name: "Free space", tokens: 137_000, color: "#fff", kind: "free" },
    ],
    totalTokens: 30_000,
    maxTokens: 200_000,
    rawMaxTokens: 200_000,
    percentage: 15,
    gridRows: [],
    model: "claude-sonnet-4-6",
    memoryFiles: [{ path: "CLAUDE.md", type: "project", tokens: 2_100 }],
    mcpTools: [
      { name: "tool_a", serverName: "t3-code", tokens: 2_000, isLoaded: true },
      { name: "tool_b", serverName: "t3-code", tokens: 1_800, isLoaded: true },
      { name: "tool_c", serverName: "github", tokens: 1_000, isLoaded: true },
      { name: "tool_d", serverName: "linear", tokens: 9_000, isLoaded: false },
    ],
    agents: [],
    skills: {
      totalSkills: 12,
      includedSkills: 12,
      tokens: 1_500,
      skillFrontmatter: [{ name: "test-t3-app", source: "project", tokens: 420 }],
    },
    autoCompactThreshold: 167_000,
    isAutoCompactEnabled: true,
    messageBreakdown: {
      toolCallTokens: 1_200,
      toolResultTokens: 10_000,
      attachmentTokens: 0,
      assistantMessageTokens: 4_200,
      userMessageTokens: 3_000,
      redirectedContextTokens: 0,
      unattributedTokens: 0,
      toolCallsByType: [],
      attachmentsByType: [],
    },
    apiUsage: null,
  };

  const mapped = mapClaudeContextUsageBreakdown(response, "2026-12-01T12:00:00.000Z");
  expect(mapped.accuracy).toBe("exact");
  expect(mapped.driver).toBe("claudeAgent");
  expect(mapped.totalTokens).toBe(30_000);
  expect(mapped.maxTokens).toBe(200_000);
  expect(mapped.autoCompactThreshold).toBe(167_000);

  // Free space is excluded from categories; deferred and buffer keep their kind.
  const mcpUsed = mapped.categories.find((c) => c.id === "mcp_tools" && c.kind === "used");
  expect(mcpUsed?.tokens).toBe(4_800);
  expect(mcpUsed?.itemCount).toBe(3);
  expect(mcpUsed?.items?.[0]).toEqual({ name: "t3-code", tokens: 3_800, detail: "2 tools" });

  const mcpDeferred = mapped.categories.find((c) => c.id === "mcp_tools" && c.kind === "deferred");
  expect(mcpDeferred?.tokens).toBe(9_000);

  const rules = mapped.categories.find((c) => c.id === "rules");
  expect(rules?.tokens).toBe(2_100);
  expect(rules?.items?.[0]?.name).toBe("CLAUDE.md");

  const buffer = mapped.categories.find((c) => c.id === "autocompact_buffer");
  expect(buffer?.kind).toBe("buffer");
  expect(buffer?.tokens).toBe(33_000);
});

it("reconciles estimated categories so used tokens sum exactly to totalTokens", () => {
  const breakdown = buildEstimatedContextUsageBreakdown({
    driver: ProviderDriverKind.make("antigravity"),
    totalTokens: 50_000,
    maxTokens: 1_000_000,
    autoCompactThreshold: 800_000,
    measuredAt: "2026-12-01T12:00:00.000Z",
    systemPrompt: { tokens: 1_400, items: [{ name: "T3 Code instructions", tokens: 1_400 }] },
    mcp: { tokens: 2_600, items: [{ name: "t3-code", tokens: 2_600 }], itemCount: 5 },
    skills: { tokens: 3_000, items: [{ name: "s1", tokens: 3_000 }], itemCount: 10 },
    rules: { tokens: 4_000, items: [{ name: "AGENTS.md", tokens: 4_000 }], itemCount: 1 },
    messages: { totalTokens: 15_000, items: [{ name: "Assistant messages", tokens: 15_000 }] },
  });

  const usedSum = breakdown.categories
    .filter((c) => c.kind === "used")
    .reduce((sum, c) => sum + c.tokens, 0);
  expect(usedSum).toBe(50_000);
  expect(breakdown.categories.find((c) => c.id === "other")?.tokens).toBe(24_000);
  expect(breakdown.categories.find((c) => c.id === "autocompact_buffer")?.tokens).toBe(200_000);
});

it.effect("scans local Antigravity rules, skills, and MCP files when estimating breakdown", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-state-" });
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-cwd-" });
    const instanceId = ProviderInstanceId.make("antigravity-test");
    const dirs = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);

    // Populate workspace rule, Antigravity user skill, and eager + lazy MCP servers.
    yield* fs.writeFileString(
      path.join(cwd, "AGENTS.md"),
      "# Workspace Rules\n" + "rule ".repeat(200),
    );
    yield* fs.makeDirectory(path.join(dirs.profile, "config", "skills", "demo-skill"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      path.join(dirs.profile, "config", "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: A helpful skill for testing context breakdown.\n---\nBody",
    );
    yield* fs.makeDirectory(path.join(dirs.profile, "antigravity-acp", "mcp", "t3-code"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      path.join(dirs.profile, "antigravity-acp", "mcp", "t3-code", "tool_search.json"),
      JSON.stringify({ name: "tool_search", description: "Search tools", parameters: { a: "b" } }),
    );
    yield* fs.makeDirectory(path.join(dirs.profile, "antigravity-acp", "mcp", "mcpfabric"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      path.join(dirs.profile, "antigravity-acp", "mcp", "mcpfabric", "screenshot.json"),
      "{}",
    );

    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ctx-1");
    const providerThreadId = ProviderThreadId.make("pt-ctx-1");
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver: ProviderDriverKind.make("antigravity"),
      providerInstanceId: instanceId,
      providerSessionId: ProviderSessionId.make("ps-ctx-1"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: {
        usedTokens: 40_000,
        maxTokens: 1_000_000,
      },
      nativeMetadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const threadManagement = {
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: threadId,
            projectId: ProjectId.make("proj-1"),
            worktreePath: cwd,
            deletedAt: null,
            activeProviderThreadId: providerThreadId,
            modelSelection: {
              instanceId,
              model: "gemini-4-neon",
            },
          },
          providerThreads: [providerThread],
          providerTurns: [],
          messages: [
            {
              id: MessageId.make("m1"),
              threadId,
              runId: null,
              nodeId: null,
              role: "user" as const,
              text: "请帮我分析上下文占用情况",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("ti1"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "command_execution" as const,
              status: "completed" as const,
              input: "rg -n contextUsage",
              output: "line1\nline2\nline3",
              updatedAt: now,
            },
          ],
        }),
    } as unknown as ThreadManagementServiceShape;

    const providerSessionManager = {
      get: () => Effect.succeed(Option.none()),
    } as unknown as ProviderSessionManagerV2Shape;

    const result = yield* getThreadContextUsageBreakdown({
      threadId,
      stateDir,
      threadManagement,
      providerSessionManager,
      resolveProjectCwd: () => Effect.succeed(cwd),
    });

    expect(result).not.toBeNull();
    expect(result?.accuracy).toBe("estimated");
    expect(result?.totalTokens).toBe(40_000);
    expect(result?.maxTokens).toBe(1_000_000);
    expect(result?.categories.some((c) => c.id === "rules" && c.tokens > 0)).toBe(true);
    expect(result?.categories.some((c) => c.id === "skills" && c.itemCount === 1)).toBe(true);
    const mcp = result?.categories.find((c) => c.id === "mcp_tools");
    expect(mcp?.itemCount).toBe(2);
    expect(mcp?.items?.map((i) => i.name).toSorted()).toEqual(["mcpfabric", "t3-code"]);
    const usedSum = (result?.categories ?? [])
      .filter((c) => c.kind === "used")
      .reduce((sum, c) => sum + c.tokens, 0);
    expect(usedSum).toBe(40_000);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("prefers exact breakdown from a live provider session when available", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ctx-claude-" });
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ctx-claude");
    const providerThreadId = ProviderThreadId.make("pt-ctx-claude");
    const instanceId = ProviderInstanceId.make("claude-test");

    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: instanceId,
      providerSessionId: ProviderSessionId.make("ps-ctx-claude"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: {
        usedTokens: 25_000,
        maxTokens: 200_000,
        autoCompactThreshold: 160_000,
      },
      nativeMetadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const threadManagement = {
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: threadId,
            projectId: ProjectId.make("proj-claude"),
            worktreePath: null,
            deletedAt: null,
            activeProviderThreadId: providerThreadId,
            modelSelection: { instanceId, model: "claude-sonnet-4-6" },
          },
          providerThreads: [providerThread],
          providerTurns: [],
          messages: [],
          turnItems: [],
        }),
    } as unknown as ThreadManagementServiceShape;

    const providerSessionManager = {
      get: () =>
        Effect.succeed(
          Option.some({
            getContextUsageBreakdown: () =>
              Effect.succeed({
                accuracy: "exact" as const,
                driver: "claudeAgent",
                totalTokens: 25_000,
                maxTokens: 200_000,
                autoCompactThreshold: null,
                categories: [
                  {
                    id: "mcp_tools" as const,
                    tokens: 5_000,
                    estimated: false,
                    kind: "used" as const,
                  },
                ],
                measuredAt: "2026-12-01T12:00:00.000Z",
              }),
          }),
        ),
    } as unknown as ProviderSessionManagerV2Shape;

    const result = yield* getThreadContextUsageBreakdown({
      threadId,
      stateDir,
      threadManagement,
      providerSessionManager,
      resolveProjectCwd: () => Effect.succeed(null),
    });

    expect(result?.accuracy).toBe("exact");
    expect(result?.autoCompactThreshold).toBe(160_000);
    expect(result?.categories[0]?.id).toBe("mcp_tools");
  }).pipe(Effect.provide(testLayer)),
);
