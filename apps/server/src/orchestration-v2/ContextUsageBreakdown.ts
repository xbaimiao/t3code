import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadContextUsageBreakdown,
  type ThreadContextUsageCategory,
  type ThreadContextUsageCategoryItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import type { ProviderSessionManagerV2Shape } from "./ProviderSessionManager.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";

const MAX_RULE_FILE_BYTES = 512 * 1024;
const MAX_SKILL_HEADER_BYTES = 8 * 1024;
const MAX_MCP_SCHEMA_BYTES = 256 * 1024;
const MAX_SKILL_FILES = 200;
const MAX_CATEGORY_ITEMS = 12;

/** Rough baseline for T3 Code's injected orchestration / runtime instructions on non-Codex drivers. */
const DEFAULT_T3_INSTRUCTIONS_TOKENS = 1_400;

/**
 * Estimates tokens with separate CJK and Latin densities so mixed Chinese/English
 * prompts stay closer to real BPE/SentencePiece token counts than a flat `chars / 4`.
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return Math.max(0, Math.round(cjkChars / 1.5 + otherChars / 3.8));
}

function trimTo(value: string, maxLength: number): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLength ? trimmed : `${trimmed.slice(0, maxLength - 1)}…`;
}

function makeItem(
  name: string,
  tokens: number,
  detail?: string,
): ThreadContextUsageCategoryItem | null {
  const cleanName = trimTo(name, 200);
  const rounded = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (cleanName === undefined || rounded <= 0) return null;
  const cleanDetail = detail !== undefined ? trimTo(detail, 160) : undefined;
  return {
    name: cleanName,
    tokens: rounded,
    ...(cleanDetail !== undefined ? { detail: cleanDetail } : {}),
  };
}

function sortAndLimitItems(
  items: ReadonlyArray<ThreadContextUsageCategoryItem>,
): ReadonlyArray<ThreadContextUsageCategoryItem> {
  return [...items]
    .toSorted((left, right) => right.tokens - left.tokens || left.name.localeCompare(right.name))
    .slice(0, MAX_CATEGORY_ITEMS);
}

/** Parses YAML frontmatter `name` and `description` from a SKILL.md header. */
export function extractSkillFrontmatterSummary(
  content: string,
  fallbackName: string,
): { readonly name: string; readonly summaryText: string } {
  const head = content.slice(0, MAX_SKILL_HEADER_BYTES);
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  const block = match?.[1] ?? "";
  let name = fallbackName;
  let description = "";
  if (block.length > 0) {
    const nameMatch = /^name:\s*(.+)$/m.exec(block);
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim().replace(/^['"]|['"]$/g, "") || fallbackName;
    }
    const descMatch = /^description:\s*(.+)$/m.exec(block);
    if (descMatch?.[1]) {
      description = descMatch[1].trim().replace(/^['"]|['"]$/g, "");
    }
  }
  const summaryText = description.length > 0 ? `- ${name}: ${description}` : `- ${name}`;
  return { name, summaryText };
}

const readBoundedText = Effect.fn("ContextUsageBreakdown.readBoundedText")(function* (
  filePath: string,
  maxBytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "File") return null;
  if (Number(stat.size) > maxBytes) {
    const bytes = yield* fs.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
    if (bytes === null) return null;
    return new TextDecoder().decode(bytes.subarray(0, maxBytes));
  }
  return yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
});

const readDirectoryNames = Effect.fn("ContextUsageBreakdown.readDirectoryNames")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [] as string[]));
});

const scanRules = Effect.fn("ContextUsageBreakdown.scanRules")(function* (input: {
  readonly cwd: string | null;
  readonly profileDirectory: string | null;
}) {
  const path = yield* Path.Path;
  const candidates: Array<{
    readonly filePath: string;
    readonly label: string;
    readonly scope: string;
  }> = [];

  if (input.profileDirectory !== null) {
    candidates.push(
      {
        filePath: path.join(input.profileDirectory, "AGENTS.md"),
        label: "AGENTS.md",
        scope: "global",
      },
      {
        filePath: path.join(input.profileDirectory, "GEMINI.md"),
        label: "GEMINI.md",
        scope: "global",
      },
    );
  }
  if (input.cwd !== null) {
    candidates.push(
      { filePath: path.join(input.cwd, "AGENTS.md"), label: "AGENTS.md", scope: "project" },
      { filePath: path.join(input.cwd, "CLAUDE.md"), label: "CLAUDE.md", scope: "project" },
      { filePath: path.join(input.cwd, "GEMINI.md"), label: "GEMINI.md", scope: "project" },
    );
  }

  const seenPaths = new Set<string>();
  const items: ThreadContextUsageCategoryItem[] = [];
  let totalTokens = 0;
  let itemCount = 0;

  for (const candidate of candidates) {
    const normalized = path.resolve(candidate.filePath).toLowerCase();
    if (seenPaths.has(normalized)) continue;
    seenPaths.add(normalized);
    const content = yield* readBoundedText(candidate.filePath, MAX_RULE_FILE_BYTES);
    if (content === null || content.trim().length === 0) continue;
    const tokens = estimateTextTokens(content);
    if (tokens <= 0) continue;
    totalTokens += tokens;
    itemCount += 1;
    const item = makeItem(candidate.label, tokens, candidate.scope);
    if (item !== null) items.push(item);
  }

  return { tokens: totalTokens, items: sortAndLimitItems(items), itemCount };
});

const scanSkills = Effect.fn("ContextUsageBreakdown.scanSkills")(function* (input: {
  readonly cwd: string | null;
  readonly profileDirectory: string | null;
}) {
  const path = yield* Path.Path;
  const skillRoots: Array<{ readonly dir: string; readonly scope: string }> = [];

  if (input.cwd !== null) {
    skillRoots.push(
      { dir: path.join(input.cwd, ".agents", "skills"), scope: "project" },
      { dir: path.join(input.cwd, ".claude", "skills"), scope: "project" },
    );
  }
  if (input.profileDirectory !== null) {
    skillRoots.push(
      { dir: path.join(input.profileDirectory, "config", "skills"), scope: "user" },
      {
        dir: path.join(input.profileDirectory, "antigravity-acp", "builtin", "skills"),
        scope: "builtin",
      },
    );
  }

  const seenNames = new Set<string>();
  const items: ThreadContextUsageCategoryItem[] = [];
  let totalTokens = 0;
  let itemCount = 0;

  for (const root of skillRoots) {
    const entries = yield* readDirectoryNames(root.dir);
    for (const entry of entries) {
      if (itemCount >= MAX_SKILL_FILES) break;
      const skillFile = path.join(root.dir, entry, "SKILL.md");
      const content = yield* readBoundedText(skillFile, MAX_SKILL_HEADER_BYTES);
      if (content === null) continue;
      const { name, summaryText } = extractSkillFrontmatterSummary(content, entry);
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      // Include the file path length Antigravity prints alongside each skill entry.
      const tokens = estimateTextTokens(`${summaryText} (${skillFile})`);
      if (tokens <= 0) continue;
      totalTokens += tokens;
      itemCount += 1;
      const item = makeItem(name, tokens, root.scope);
      if (item !== null) items.push(item);
    }
  }

  return { tokens: totalTokens, items: sortAndLimitItems(items), itemCount };
});

const scanAntigravityMcp = Effect.fn("ContextUsageBreakdown.scanAntigravityMcp")(function* (
  profileDirectory: string,
) {
  const path = yield* Path.Path;
  const mcpRoot = path.join(profileDirectory, "antigravity-acp", "mcp");
  const servers = yield* readDirectoryNames(mcpRoot);

  const items: ThreadContextUsageCategoryItem[] = [];
  let totalTokens = 0;
  let totalTools = 0;

  for (const serverName of servers) {
    const serverDir = path.join(mcpRoot, serverName);
    const files = yield* readDirectoryNames(serverDir);
    const toolFiles = files.filter((file) => file.endsWith(".json"));
    if (toolFiles.length === 0) continue;

    totalTools += toolFiles.length;
    // T3 Code registers its own MCP bridge as eager tool declarations; other servers stay lazy.
    const isEager = serverName === "t3-code";
    let serverTokens = 0;

    if (isEager) {
      for (const toolFile of toolFiles) {
        const raw = yield* readBoundedText(path.join(serverDir, toolFile), MAX_MCP_SCHEMA_BYTES);
        if (raw !== null) {
          serverTokens += estimateTextTokens(raw);
        }
      }
    } else {
      const toolNames = toolFiles.map((file) => file.slice(0, -".json".length));
      const listing = `# ${serverName}\nLazy:\n${toolNames.join("\n")}`;
      serverTokens = estimateTextTokens(listing);
    }

    if (serverTokens <= 0) continue;
    totalTokens += serverTokens;
    const item = makeItem(
      serverName,
      serverTokens,
      isEager ? `${toolFiles.length} eager tools` : `${toolFiles.length} lazy tools`,
    );
    if (item !== null) items.push(item);
  }

  return { tokens: totalTokens, items: sortAndLimitItems(items), itemCount: totalTools };
});

function serializeUnknownForEstimate(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function estimateTurnItemText(item: OrchestrationV2TurnItem): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.text;
    case "reasoning":
      return item.text;
    case "command_execution":
      return [item.input, item.output ?? ""].join("\n");
    case "file_change":
      return [item.fileName, item.diffStr ?? "", item.newStr ?? "", item.oldStr ?? ""].join("\n");
    case "dynamic_tool":
      return [
        item.toolName ?? "",
        serializeUnknownForEstimate(item.input),
        serializeUnknownForEstimate(item.output),
      ].join("\n");
    case "file_search":
      return [item.pattern ?? "", serializeUnknownForEstimate(item.results)].join("\n");
    case "web_search":
      return [(item.patterns ?? []).join("\n"), serializeUnknownForEstimate(item.results)].join(
        "\n",
      );
    case "subagent":
      return [item.prompt, item.result ?? ""].join("\n");
    case "compaction":
      return item.summary ?? "";
    default:
      return "";
  }
}

function estimateConversationTokens(input: {
  readonly activeProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): {
  readonly totalTokens: number;
  readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>;
} {
  const relevantTurnItems =
    input.activeProviderThreadId === null
      ? input.turnItems
      : input.turnItems.filter(
          (item) =>
            item.providerThreadId === null ||
            item.providerThreadId === input.activeProviderThreadId,
        );

  let lastCompactionMs = Number.NEGATIVE_INFINITY;
  let lastCompactionSummaryTokens = 0;
  for (const item of relevantTurnItems) {
    if (item.type !== "compaction") continue;
    const atMs = DateTime.toEpochMillis(item.updatedAt);
    if (atMs >= lastCompactionMs) {
      lastCompactionMs = atMs;
      lastCompactionSummaryTokens = estimateTextTokens(item.summary ?? "");
    }
  }

  let userTokens = 0;
  let assistantTokens = 0;
  let toolTokens = 0;

  for (const message of input.messages) {
    if (DateTime.toEpochMillis(message.createdAt) < lastCompactionMs) continue;
    const tokens = estimateTextTokens(message.text);
    if (message.role === "user") {
      userTokens += tokens;
    } else if (message.role === "assistant") {
      assistantTokens += tokens;
    }
  }

  for (const item of relevantTurnItems) {
    if (DateTime.toEpochMillis(item.updatedAt) < lastCompactionMs) continue;
    if (
      item.type === "user_message" ||
      item.type === "assistant_message" ||
      item.type === "compaction"
    ) {
      continue;
    }
    toolTokens += estimateTextTokens(estimateTurnItemText(item));
  }

  const totalTokens = userTokens + assistantTokens + toolTokens + lastCompactionSummaryTokens;
  const items = sortAndLimitItems(
    [
      makeItem("Tool calls & output", toolTokens),
      makeItem("Assistant messages", assistantTokens),
      makeItem("User messages", userTokens),
      makeItem("Compaction summary", lastCompactionSummaryTokens),
    ].filter((item): item is ThreadContextUsageCategoryItem => item !== null),
  );
  return { totalTokens, items };
}

function resolveSnapshotWindow(input: {
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}): {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | null;
} | null {
  const threadUsage = input.activeProviderThread?.contextUsage ?? null;
  let latestTurnUsage: OrchestrationV2ProviderTurn["tokenUsage"] | undefined;
  for (const turn of input.providerTurns) {
    if (turn.tokenUsage === undefined) continue;
    if (
      input.activeProviderThread !== undefined &&
      turn.providerThreadId !== input.activeProviderThread.id
    ) {
      continue;
    }
    if (
      latestTurnUsage === undefined ||
      Date.parse(turn.tokenUsage.updatedAt) >= Date.parse(latestTurnUsage.updatedAt)
    ) {
      latestTurnUsage = turn.tokenUsage;
    }
  }

  const usedTokens = threadUsage?.usedTokens ?? latestTurnUsage?.usedTokens ?? null;
  if (usedTokens === null) return null;

  const maxTokens = threadUsage?.maxTokens ?? latestTurnUsage?.maxTokens ?? null;
  const autoCompactThreshold =
    threadUsage?.autoCompactThreshold ?? latestTurnUsage?.autoCompactThreshold ?? null;

  return {
    usedTokens: Math.max(0, Math.round(usedTokens)),
    maxTokens: maxTokens !== null && maxTokens > 0 ? Math.round(maxTokens) : null,
    autoCompactThreshold:
      autoCompactThreshold !== null && autoCompactThreshold > 0
        ? Math.round(autoCompactThreshold)
        : null,
  };
}

function estimateT3InstructionsTokens(
  driver: ProviderDriverKind | null,
  model: string,
): { readonly tokens: number; readonly items: ReadonlyArray<ThreadContextUsageCategoryItem> } {
  if (driver === "codex") {
    const entries = buildCodexAdditionalContext({ model });
    let total = 0;
    const items: ThreadContextUsageCategoryItem[] = [];
    for (const [key, entry] of Object.entries(entries)) {
      const value = typeof entry === "string" ? entry : entry.value;
      const tokens = estimateTextTokens(value);
      total += tokens;
      const item = makeItem(key, tokens);
      if (item !== null) items.push(item);
    }
    return { tokens: total, items: sortAndLimitItems(items) };
  }
  const item = makeItem("T3 Code instructions", DEFAULT_T3_INSTRUCTIONS_TOKENS);
  return {
    tokens: DEFAULT_T3_INSTRUCTIONS_TOKENS,
    items: item !== null ? [item] : [],
  };
}

/**
 * Reconciles locally estimated categories against the provider's authoritative `usedTokens`
 * so the sum of `used` categories never exceeds or diverges from the headline context figure.
 */
export function buildEstimatedContextUsageBreakdown(input: {
  readonly driver: ProviderDriverKind | null;
  readonly totalTokens: number;
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly measuredAt: string;
  readonly systemPrompt: {
    readonly tokens: number;
    readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>;
  };
  readonly mcp: {
    readonly tokens: number;
    readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>;
    readonly itemCount: number;
  };
  readonly skills: {
    readonly tokens: number;
    readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>;
    readonly itemCount: number;
  };
  readonly rules: {
    readonly tokens: number;
    readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>;
    readonly itemCount: number;
  };
  readonly messages: {
    readonly totalTokens: number;
    readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>;
  };
}): ThreadContextUsageBreakdown {
  const total = Math.max(0, Math.round(input.totalTokens));
  const rawStatic = [
    {
      id: "system_prompt" as const,
      tokens: input.systemPrompt.tokens,
      items: input.systemPrompt.items,
      itemCount: input.systemPrompt.items.length,
    },
    {
      id: "mcp_tools" as const,
      tokens: input.mcp.tokens,
      items: input.mcp.items,
      itemCount: input.mcp.itemCount,
    },
    {
      id: "skills" as const,
      tokens: input.skills.tokens,
      items: input.skills.items,
      itemCount: input.skills.itemCount,
    },
    {
      id: "rules" as const,
      tokens: input.rules.tokens,
      items: input.rules.items,
      itemCount: input.rules.itemCount,
    },
  ].filter((entry) => entry.tokens > 0);

  const staticSum = rawStatic.reduce((sum, entry) => sum + entry.tokens, 0);
  const scale = staticSum > total && staticSum > 0 ? total / staticSum : 1;

  const categories: ThreadContextUsageCategory[] = [];
  let allocated = 0;

  for (const entry of rawStatic) {
    const tokens = Math.min(total - allocated, Math.round(entry.tokens * scale));
    if (tokens <= 0) continue;
    allocated += tokens;
    categories.push({
      id: entry.id,
      tokens,
      estimated: true,
      kind: "used",
      ...(entry.itemCount > 0 ? { itemCount: entry.itemCount } : {}),
      ...(entry.items.length > 0 ? { items: entry.items } : {}),
    });
  }

  const remainingAfterStatic = Math.max(0, total - allocated);
  const messageTokens = Math.min(
    remainingAfterStatic,
    Math.max(0, Math.round(input.messages.totalTokens)),
  );
  if (messageTokens > 0) {
    allocated += messageTokens;
    categories.push({
      id: "messages",
      tokens: messageTokens,
      estimated: true,
      kind: "used",
      ...(input.messages.items.length > 0 ? { items: input.messages.items } : {}),
    });
  }

  const residual = Math.max(0, total - allocated);
  if (residual > 0) {
    categories.push({
      id: "other",
      tokens: residual,
      estimated: true,
      kind: "used",
    });
  }

  categories.sort((left, right) => right.tokens - left.tokens);

  if (
    input.maxTokens !== null &&
    input.autoCompactThreshold !== null &&
    input.autoCompactThreshold < input.maxTokens
  ) {
    categories.push({
      id: "autocompact_buffer",
      tokens: input.maxTokens - input.autoCompactThreshold,
      estimated: false,
      kind: "buffer",
    });
  }

  return {
    accuracy: "estimated",
    ...(input.driver !== null ? { driver: input.driver } : {}),
    totalTokens: total,
    maxTokens: input.maxTokens,
    autoCompactThreshold: input.autoCompactThreshold,
    categories,
    measuredAt: input.measuredAt,
  };
}

export const getThreadContextUsageBreakdown = Effect.fn("ContextUsageBreakdown.get")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly stateDir: string;
    readonly threadManagement: ThreadManagementServiceShape;
    readonly providerSessionManager: ProviderSessionManagerV2Shape;
    readonly resolveProjectCwd: (projectId: ProjectId) => Effect.Effect<string | null>;
  }): Effect.fn.Return<
    ThreadContextUsageBreakdown | null,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const records = yield* input.threadManagement
      .getThreadRecords(input.threadId, [
        "providerThreads",
        "providerTurns",
        "messages",
        "turnItems",
      ])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null || records.thread.deletedAt !== null) return null;

    const activeProviderThread =
      records.providerThreads.find(
        (candidate) => candidate.id === records.thread.activeProviderThreadId,
      ) ?? records.providerThreads.at(-1);

    const snapshotWindow = resolveSnapshotWindow({
      activeProviderThread,
      providerTurns: records.providerTurns,
    });

    // Prefer an exact breakdown from the live provider session when supported (e.g. Claude Code).
    if (activeProviderThread?.providerSessionId != null) {
      const liveRuntime = yield* input.providerSessionManager
        .get(activeProviderThread.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(liveRuntime) && liveRuntime.value.getContextUsageBreakdown !== undefined) {
        const exact = yield* liveRuntime.value
          .getContextUsageBreakdown({ providerThread: activeProviderThread })
          .pipe(Effect.orElseSucceed(() => null));
        if (exact !== null) {
          return {
            ...exact,
            maxTokens: exact.maxTokens ?? snapshotWindow?.maxTokens ?? null,
            autoCompactThreshold:
              exact.autoCompactThreshold ?? snapshotWindow?.autoCompactThreshold ?? null,
          };
        }
      }
    }

    if (snapshotWindow === null) return null;

    const driver: ProviderDriverKind | null = activeProviderThread?.driver ?? null;
    const instanceId: ProviderInstanceId =
      activeProviderThread?.providerInstanceId ?? records.thread.modelSelection.instanceId;

    const cwd =
      records.thread.worktreePath ?? (yield* input.resolveProjectCwd(records.thread.projectId));

    let profileDirectory: string | null = null;
    if (driver === "antigravity") {
      const directories = yield* resolveAntigravityInstanceDirectories(
        input.stateDir,
        instanceId,
      ).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.orElseSucceed(() => null),
      );
      profileDirectory = directories?.profile ?? null;
    }

    const [rules, skills, mcp] = yield* Effect.all([
      scanRules({ cwd, profileDirectory }),
      scanSkills({ cwd, profileDirectory }),
      profileDirectory !== null
        ? scanAntigravityMcp(profileDirectory)
        : Effect.succeed({
            tokens: 0,
            items: [] as ThreadContextUsageCategoryItem[],
            itemCount: 0,
          }),
    ]);

    const systemPrompt = estimateT3InstructionsTokens(driver, records.thread.modelSelection.model);
    const messages = estimateConversationTokens({
      activeProviderThreadId: activeProviderThread?.id ?? null,
      messages: records.messages,
      turnItems: records.turnItems,
    });
    const now = yield* DateTime.now;

    return buildEstimatedContextUsageBreakdown({
      driver,
      totalTokens: snapshotWindow.usedTokens,
      maxTokens: snapshotWindow.maxTokens,
      autoCompactThreshold: snapshotWindow.autoCompactThreshold,
      measuredAt: DateTime.formatIso(now),
      systemPrompt,
      mcp,
      skills,
      rules,
      messages,
    });
  },
);
