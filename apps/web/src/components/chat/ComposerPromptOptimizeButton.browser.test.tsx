import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  allowed: true,
  optimizeMock: vi.fn(),
  toastAddMock: vi.fn(),
}));

const allowedAtom = Atom.make(true);
const deniedAtom = Atom.make(false);

vi.mock("../../state/orchestration", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/orchestration")>();
  return {
    ...actual,
    optimizeComposerPrompt: {
      ...actual.optimizeComposerPrompt,
      permissionAtom: () => (mockState.allowed ? allowedAtom : deniedAtom),
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockState.optimizeMock,
}));

vi.mock("../ui/toast", () => ({
  toastManager: {
    add: (...args: Array<unknown>) => mockState.toastAddMock(...args),
  },
}));

import {
  ComposerPromptOptimizeButton,
  resolveRestorablePromptDraft,
} from "./ComposerPromptOptimizeButton";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const PROJECT_ID = ProjectId.make("project-1");

function Harness(props: {
  readonly initialPrompt?: string;
  readonly draftTargetKey?: string;
  readonly simulateConcurrentEdit?: boolean;
}) {
  const [prompt, setPrompt] = useState(props.initialPrompt ?? "");
  const [targetKey, setTargetKey] = useState(props.draftTargetKey ?? "draft:1");

  return (
    <div>
      <textarea
        aria-label="Draft prompt"
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
      />
      <button type="button" onClick={() => setTargetKey("draft:2")}>
        Switch draft
      </button>
      <ComposerPromptOptimizeButton
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PROJECT_ID}
        draftTargetKey={targetKey}
        prompt={prompt}
        readPrompt={() => prompt}
        onApplyOptimizedPrompt={(originalPrompt, optimizedPrompt) => {
          if (props.simulateConcurrentEdit || prompt !== originalPrompt) {
            return false;
          }
          setPrompt(optimizedPrompt);
          return true;
        }}
        onRestoreOriginalPrompt={(originalPrompt) => {
          setPrompt(originalPrompt);
          return true;
        }}
      />
    </div>
  );
}

function setup() {
  mockState.allowed = true;
  mockState.optimizeMock.mockReset();
  mockState.toastAddMock.mockReset();
}

describe("resolveRestorablePromptDraft", () => {
  it("returns null when draft target changed, prompt cleared, or prompt equals original", () => {
    const saved = { targetKey: "draft:1", originalPrompt: "rough draft" };
    expect(resolveRestorablePromptDraft(saved, "draft:1", "polished draft")).toEqual(saved);
    expect(resolveRestorablePromptDraft(saved, "draft:2", "polished draft")).toBeNull();
    expect(resolveRestorablePromptDraft(saved, "draft:1", "")).toBeNull();
    expect(resolveRestorablePromptDraft(saved, "draft:1", "rough draft")).toBeNull();
    expect(resolveRestorablePromptDraft(null, "draft:1", "polished draft")).toBeNull();
  });
});

describe("ComposerPromptOptimizeButton", () => {
  it("stays hidden when empty or when permission is denied", async () => {
    setup();
    await using emptyScreen = await render(<Harness initialPrompt="" />, { router: false });
    await expect
      .element(emptyScreen.getByRole("button", { name: "Optimize prompt" }))
      .not.toBeInTheDocument();

    mockState.allowed = false;
    await using deniedScreen = await render(<Harness initialPrompt="fix tests" />, {
      router: false,
    });
    await expect
      .element(deniedScreen.getByRole("button", { name: "Optimize prompt" }))
      .not.toBeInTheDocument();
  });

  it("replaces prompt on click and restores original draft on Restore click", async () => {
    setup();
    mockState.optimizeMock.mockResolvedValue({
      _tag: "Success",
      value: { prompt: "1. Diagnose the login token check.\n2. Add regression tests." },
    });

    await using screen = await render(<Harness initialPrompt="修一下登录校验加测试" />, {
      router: false,
    });

    const optimizeButton = screen.getByRole("button", { name: "Optimize prompt" });
    await userEvent.click(optimizeButton);

    await expect
      .element(screen.getByLabelText("Draft prompt"))
      .toHaveValue("1. Diagnose the login token check.\n2. Add regression tests.");
    const restoreButton = screen.getByRole("button", { name: "Restore original prompt" });
    await expect.element(restoreButton).toBeVisible();

    await userEvent.click(restoreButton);
    await expect.element(screen.getByLabelText("Draft prompt")).toHaveValue("修一下登录校验加测试");
    await expect.element(restoreButton).not.toBeInTheDocument();
  });

  it("shows an error toast and keeps original draft untouched on failure", async () => {
    setup();
    mockState.optimizeMock.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail({ message: "No text generation provider is available." }),
    });

    await using screen = await render(<Harness initialPrompt="keep my draft" />, {
      router: false,
    });

    await userEvent.click(screen.getByRole("button", { name: "Optimize prompt" }));

    await expect.element(screen.getByLabelText("Draft prompt")).toHaveValue("keep my draft");
    expect(mockState.toastAddMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Prompt optimization failed",
        description: "No text generation provider is available.",
      }),
    );
    await expect
      .element(screen.getByRole("button", { name: "Restore original prompt" }))
      .not.toBeInTheDocument();
  });

  it("ignores late responses when switching drafts mid-request", async () => {
    setup();
    let resolvePending: ((value: unknown) => void) | undefined;
    mockState.optimizeMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    await using screen = await render(<Harness initialPrompt="draft one" />, { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Optimize prompt" }));

    await expect.element(screen.getByRole("button", { name: "Optimizing prompt…" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Switch draft" }));
    resolvePending?.({ _tag: "Success", value: { prompt: "stale result" } });

    await expect.element(screen.getByLabelText("Draft prompt")).toHaveValue("draft one");
    await expect
      .element(screen.getByRole("button", { name: "Restore original prompt" }))
      .not.toBeInTheDocument();
  });

  it("preserves the original draft across consecutive re-optimizations and ignores concurrent edits", async () => {
    setup();
    mockState.optimizeMock
      .mockResolvedValueOnce({ _tag: "Success", value: { prompt: "first optimized" } })
      .mockResolvedValueOnce({ _tag: "Success", value: { prompt: "second optimized" } });

    await using screen = await render(<Harness initialPrompt="original draft" />, {
      router: false,
    });

    await userEvent.click(screen.getByRole("button", { name: "Optimize prompt" }));
    await expect.element(screen.getByLabelText("Draft prompt")).toHaveValue("first optimized");

    await userEvent.click(screen.getByRole("button", { name: "Optimize prompt" }));
    await expect.element(screen.getByLabelText("Draft prompt")).toHaveValue("second optimized");

    await userEvent.click(screen.getByRole("button", { name: "Restore original prompt" }));
    await expect.element(screen.getByLabelText("Draft prompt")).toHaveValue("original draft");

    mockState.optimizeMock.mockResolvedValueOnce({
      _tag: "Success",
      value: { prompt: "should not apply" },
    });
    await using concurrentScreen = await render(
      <Harness initialPrompt="edited while waiting" simulateConcurrentEdit />,
      { router: false },
    );
    await userEvent.click(concurrentScreen.getByRole("button", { name: "Optimize prompt" }));
    await expect
      .element(concurrentScreen.getByLabelText("Draft prompt"))
      .toHaveValue("edited while waiting");
    await expect
      .element(concurrentScreen.getByRole("button", { name: "Restore original prompt" }))
      .not.toBeInTheDocument();
  });
});
