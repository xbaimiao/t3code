import { describe, expect, it } from "vite-plus/test";

import {
  nextRestorablePromptDraft,
  resolveRestorablePromptDraft,
} from "./ComposerPromptOptimizeButton";

describe("resolveRestorablePromptDraft", () => {
  it("returns the saved draft while on the same target with modified non-empty text", () => {
    const saved = { targetKey: "env-1:thread-1", originalPrompt: "帮我修一下登录报错" };
    expect(
      resolveRestorablePromptDraft(saved, "env-1:thread-1", "1. 排查登录报错\n2. 补充测试"),
    ).toEqual(saved);
  });

  it("returns null when no draft is saved, target changed, text cleared, or text matches original", () => {
    const saved = { targetKey: "env-1:thread-1", originalPrompt: "rough draft" };
    expect(resolveRestorablePromptDraft(null, "env-1:thread-1", "polished draft")).toBeNull();
    expect(resolveRestorablePromptDraft(saved, "env-1:thread-2", "polished draft")).toBeNull();
    expect(resolveRestorablePromptDraft(saved, "env-1:thread-1", "")).toBeNull();
    expect(resolveRestorablePromptDraft(saved, "env-1:thread-1", "rough draft")).toBeNull();
  });
});

describe("nextRestorablePromptDraft", () => {
  it("preserves the true original draft across consecutive re-optimizations of unmodified output", () => {
    const first = nextRestorablePromptDraft(null, "draft:1", "帮我修登录", "V1 优化");
    expect(first).toEqual({
      targetKey: "draft:1",
      originalPrompt: "帮我修登录",
      lastOptimizedPrompt: "V1 优化",
    });

    const second = nextRestorablePromptDraft(first, "draft:1", "V1 优化", "V2 优化");
    expect(second).toEqual({
      targetKey: "draft:1",
      originalPrompt: "帮我修登录",
      lastOptimizedPrompt: "V2 优化",
    });
  });

  it("updates the restore snapshot when the user edited the prompt before optimizing again or switched targets", () => {
    const first = nextRestorablePromptDraft(null, "draft:1", "rough", "V1");
    const afterManualEdit = nextRestorablePromptDraft(first, "draft:1", "V1 + my edits", "V2");
    expect(afterManualEdit).toEqual({
      targetKey: "draft:1",
      originalPrompt: "V1 + my edits",
      lastOptimizedPrompt: "V2",
    });

    const otherTarget = nextRestorablePromptDraft(first, "draft:2", "V1", "V2");
    expect(otherTarget).toEqual({
      targetKey: "draft:2",
      originalPrompt: "V1",
      lastOptimizedPrompt: "V2",
    });
  });
});
