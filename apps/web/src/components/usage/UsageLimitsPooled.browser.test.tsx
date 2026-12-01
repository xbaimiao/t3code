import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled layout and Antigravity Claude & GPT toggle", () => {
  it("switches between account and window layouts and hides Claude & GPT windows", async () => {
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    function antigravityAccount(
      instanceId: string,
      displayName: string,
      geminiUsed: number,
      sharedUsed: number,
    ): ServerProvider {
      return {
        ...managedChatGpt(instanceId, displayName),
        driver: ProviderDriverKind.make("antigravity"),
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "gemini-5h",
              label: "Gemini · 5-hour",
              kind: "session",
              usedPercent: geminiUsed,
            },
            {
              id: "3p-5h",
              label: "Claude & GPT (shared) · 5-hour",
              kind: "session",
              usedPercent: sharedUsed,
            },
          ],
        },
      };
    }

    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              antigravityAccount("ag_1", "Z1", 0, 0),
              antigravityAccount("ag_2", "Z2", 2, 100),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Z1")).toBeVisible();
    await expect.element(screen.getByText("Z2")).toBeVisible();
    await expect.element(screen.getByText("Claude & GPT (shared) · 5-hour").first()).toBeVisible();

    await screen.getByRole("switch", { name: "Show Claude & GPT limits" }).click();
    await expect
      .element(screen.getByText("Claude & GPT (shared) · 5-hour"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Gemini · 5-hour").first()).toBeVisible();

    await screen.getByRole("button", { name: "By window" }).click();
    await expect.element(screen.getByText("99%")).toBeVisible();
  });
});
