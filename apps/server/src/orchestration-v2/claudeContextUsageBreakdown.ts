import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import {
  IsoDateTime,
  type ThreadContextUsageBreakdown,
  type ThreadContextUsageCategory,
  type ThreadContextUsageCategoryId,
  type ThreadContextUsageCategoryItem,
} from "@t3tools/contracts";

const MAX_CATEGORY_ITEMS = 12;

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function clampPositiveInt(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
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
  const rounded = clampNonNegativeInt(tokens);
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

function mapClaudeCategoryId(
  category: SDKControlGetContextUsageResponse["categories"][number],
): ThreadContextUsageCategoryId | null {
  if (category.kind === "free") return null;
  switch (category.id) {
    case "system_prompt":
      return "system_prompt";
    case "system_tools":
    case "system_tools_deferred":
      return "system_tools";
    case "mcp_tools":
    case "mcp_tools_deferred":
      return "mcp_tools";
    case "mcp_instructions":
      return "mcp_instructions";
    case "skills":
      return "skills";
    case "memory_files":
      return "rules";
    case "custom_agents":
      return "custom_agents";
    case "messages":
      return "messages";
    case "autocompact_buffer":
    case "compact_buffer":
      return "autocompact_buffer";
    case "free_space":
      return null;
    default: {
      // Fallback for older Claude CLI builds that predate stable category ids.
      const normalized = category.name.trim().toLowerCase();
      if (normalized.includes("system prompt")) return "system_prompt";
      if (normalized.includes("system tool")) return "system_tools";
      if (normalized.includes("mcp") && normalized.includes("instruction")) {
        return "mcp_instructions";
      }
      if (normalized.includes("mcp")) return "mcp_tools";
      if (normalized.includes("skill")) return "skills";
      if (normalized.includes("memory") || normalized.includes("claude.md")) return "rules";
      if (normalized.includes("agent")) return "custom_agents";
      if (normalized.includes("message")) return "messages";
      if (normalized.includes("compact") || category.kind === "buffer") {
        return "autocompact_buffer";
      }
      return "other";
    }
  }
}

function buildMcpToolItems(
  response: SDKControlGetContextUsageResponse,
  deferred: boolean,
): { readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>; readonly count: number } {
  const byServer = new Map<string, { tokens: number; count: number }>();
  let totalCount = 0;
  for (const tool of response.mcpTools) {
    const isLoaded = tool.isLoaded !== false;
    if (deferred ? isLoaded : !isLoaded) continue;
    totalCount += 1;
    const serverName = tool.serverName.trim() || "mcp";
    const entry = byServer.get(serverName) ?? { tokens: 0, count: 0 };
    entry.tokens += clampNonNegativeInt(tool.tokens);
    entry.count += 1;
    byServer.set(serverName, entry);
  }
  const items: ThreadContextUsageCategoryItem[] = [];
  for (const [serverName, entry] of byServer) {
    const item = makeItem(serverName, entry.tokens, `${entry.count} tools`);
    if (item !== null) items.push(item);
  }
  return { items: sortAndLimitItems(items), count: totalCount };
}

function buildMessageItems(
  breakdown: NonNullable<SDKControlGetContextUsageResponse["messageBreakdown"]>,
): ReadonlyArray<ThreadContextUsageCategoryItem> {
  const candidates = [
    makeItem("Tool results", breakdown.toolResultTokens),
    makeItem("Assistant messages", breakdown.assistantMessageTokens),
    makeItem("User messages", breakdown.userMessageTokens),
    makeItem("Tool calls", breakdown.toolCallTokens),
    makeItem("Attachments", breakdown.attachmentTokens),
    makeItem("Redirected context", breakdown.redirectedContextTokens),
    makeItem("Other message content", breakdown.unattributedTokens),
  ].filter((item): item is ThreadContextUsageCategoryItem => item !== null);
  return sortAndLimitItems(candidates);
}

function itemsForClaudeCategory(
  id: ThreadContextUsageCategoryId,
  kind: "used" | "buffer" | "deferred",
  response: SDKControlGetContextUsageResponse,
): { readonly items: ReadonlyArray<ThreadContextUsageCategoryItem>; readonly itemCount?: number } {
  switch (id) {
    case "system_prompt": {
      const sections = response.systemPromptSections ?? [];
      const items = sortAndLimitItems(
        sections
          .map((section) => makeItem(section.name, section.tokens))
          .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
      );
      return { items, ...(sections.length > 0 ? { itemCount: sections.length } : {}) };
    }
    case "system_tools": {
      if (kind === "deferred") {
        const tools = (response.deferredBuiltinTools ?? []).filter((tool) => !tool.isLoaded);
        const items = sortAndLimitItems(
          tools
            .map((tool) => makeItem(tool.name, tool.tokens))
            .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
        );
        return { items, ...(tools.length > 0 ? { itemCount: tools.length } : {}) };
      }
      const tools = response.systemTools ?? [];
      const items = sortAndLimitItems(
        tools
          .map((tool) => makeItem(tool.name, tool.tokens))
          .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
      );
      return { items, ...(tools.length > 0 ? { itemCount: tools.length } : {}) };
    }
    case "mcp_tools": {
      const grouped = buildMcpToolItems(response, kind === "deferred");
      return {
        items: grouped.items,
        ...(grouped.count > 0 ? { itemCount: grouped.count } : {}),
      };
    }
    case "mcp_instructions": {
      const instructions = response.mcpInstructions ?? [];
      const items = sortAndLimitItems(
        instructions
          .map((entry) => makeItem(entry.serverName, entry.tokens))
          .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
      );
      return { items, ...(instructions.length > 0 ? { itemCount: instructions.length } : {}) };
    }
    case "skills": {
      const frontmatter = response.skills?.skillFrontmatter ?? [];
      const items = sortAndLimitItems(
        frontmatter
          .map((skill) => makeItem(skill.name, skill.tokens, skill.source))
          .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
      );
      const count = response.skills?.includedSkills ?? response.skills?.totalSkills;
      return { items, ...(count !== undefined && count > 0 ? { itemCount: count } : {}) };
    }
    case "rules": {
      const items = sortAndLimitItems(
        response.memoryFiles
          .map((file) => makeItem(file.path, file.tokens, file.type))
          .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
      );
      return {
        items,
        ...(response.memoryFiles.length > 0 ? { itemCount: response.memoryFiles.length } : {}),
      };
    }
    case "custom_agents": {
      const items = sortAndLimitItems(
        response.agents
          .map((agent) => makeItem(agent.agentType, agent.tokens, agent.source))
          .filter((item): item is ThreadContextUsageCategoryItem => item !== null),
      );
      return {
        items,
        ...(response.agents.length > 0 ? { itemCount: response.agents.length } : {}),
      };
    }
    case "messages": {
      const items =
        response.messageBreakdown !== undefined ? buildMessageItems(response.messageBreakdown) : [];
      return { items };
    }
    default:
      return { items: [] };
  }
}

/** Normalizes Claude Agent SDK `getContextUsage` output into T3 Code's wire breakdown contract. */
export function mapClaudeContextUsageBreakdown(
  response: SDKControlGetContextUsageResponse,
  measuredAt: IsoDateTime,
): ThreadContextUsageBreakdown {
  const categories: ThreadContextUsageCategory[] = [];
  for (const row of response.categories) {
    const id = mapClaudeCategoryId(row);
    if (id === null) continue;
    const tokens = clampNonNegativeInt(row.tokens);
    if (tokens <= 0) continue;
    const kind =
      row.kind === "buffer"
        ? "buffer"
        : row.kind === "deferred" || row.isDeferred === true
          ? "deferred"
          : "used";
    const { items, itemCount } = itemsForClaudeCategory(id, kind, response);
    const label = id === "other" ? trimTo(row.name, 120) : undefined;
    categories.push({
      id,
      ...(label !== undefined ? { label } : {}),
      tokens,
      estimated: false,
      kind,
      ...(itemCount !== undefined ? { itemCount } : {}),
      ...(items.length > 0 ? { items } : {}),
    });
  }

  return {
    accuracy: "exact",
    driver: "claudeAgent",
    totalTokens: clampNonNegativeInt(response.totalTokens),
    maxTokens: clampPositiveInt(response.maxTokens),
    autoCompactThreshold: clampPositiveInt(response.autoCompactThreshold),
    categories,
    measuredAt,
  };
}
