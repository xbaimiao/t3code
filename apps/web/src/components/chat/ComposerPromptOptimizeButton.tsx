import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { useGT } from "gt-react";
import { PencilLineIcon, Undo2Icon } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { optimizeComposerPrompt } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const keepFocus = (event: PointerEvent) => event.preventDefault();

export interface RestorablePromptDraft {
  readonly targetKey: string;
  readonly originalPrompt: string;
  readonly lastOptimizedPrompt?: string;
}

/** True when the saved pre-optimization draft still applies to the active composer target and text. */
export function resolveRestorablePromptDraft(
  restorable: RestorablePromptDraft | null,
  targetKey: string,
  prompt: string,
): RestorablePromptDraft | null {
  if (
    restorable === null ||
    restorable.targetKey !== targetKey ||
    prompt.length === 0 ||
    prompt === restorable.originalPrompt
  ) {
    return null;
  }
  return restorable;
}

/** Preserves the true original draft across consecutive re-optimizations of unmodified output. */
export function nextRestorablePromptDraft(
  current: RestorablePromptDraft | null,
  targetKey: string,
  beforeOptimizePrompt: string,
  optimizedPrompt: string,
): RestorablePromptDraft {
  const preserveOriginal =
    current !== null &&
    current.targetKey === targetKey &&
    current.lastOptimizedPrompt === beforeOptimizePrompt;
  return {
    targetKey,
    originalPrompt: preserveOriginal ? current.originalPrompt : beforeOptimizePrompt,
    lastOptimizedPrompt: optimizedPrompt,
  };
}

function extractOptimizeFailureMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const squashed = Cause.squash(cause);
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "message" in squashed &&
    typeof squashed.message === "string" &&
    squashed.message.trim().length > 0
  ) {
    return squashed.message.trim();
  }
  return fallback;
}

export function ComposerPromptOptimizeButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly draftTargetKey: string;
  readonly prompt: string;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly readPrompt: () => string;
  readonly onApplyOptimizedPrompt: (originalPrompt: string, optimizedPrompt: string) => boolean;
  readonly onRestoreOriginalPrompt: (originalPrompt: string) => boolean;
}) {
  const gt = useGT();
  const canOptimizePermission = useAtomValue(
    optimizeComposerPrompt.permissionAtom(props.environmentId),
  );
  const runOptimize = useAtomCommand(optimizeComposerPrompt, { reportFailure: false });
  const [optimizingTargetKey, setOptimizingTargetKey] = useState<string | null>(null);
  const [restorableDraft, setRestorableDraft] = useState<RestorablePromptDraft | null>(null);
  const requestIdRef = useRef(0);
  const activeTargetRef = useRef(props.draftTargetKey);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks active target and invalidates pending RPC results on switch or unmount
  useEffect(() => {
    activeTargetRef.current = props.draftTargetKey;
    return () => {
      requestIdRef.current += 1;
    };
  }, [props.draftTargetKey]);

  if (
    restorableDraft !== null &&
    (restorableDraft.targetKey !== props.draftTargetKey || props.prompt.length === 0)
  ) {
    setRestorableDraft(null);
  }
  if (optimizingTargetKey !== null && optimizingTargetKey !== props.draftTargetKey) {
    setOptimizingTargetKey(null);
  }

  const isOptimizing = optimizingTargetKey === props.draftTargetKey;
  const activeRestorable = resolveRestorablePromptDraft(
    restorableDraft,
    props.draftTargetKey,
    props.prompt,
  );
  const hasPromptText = props.prompt.trim().length > 0;

  if (!canOptimizePermission || (!hasPromptText && !isOptimizing && activeRestorable === null)) {
    return null;
  }

  const handleOptimize = () => {
    if (props.disabled || isOptimizing) return;
    const originalPrompt = props.readPrompt();
    if (originalPrompt.trim().length === 0) return;

    const targetKey = props.draftTargetKey;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setOptimizingTargetKey(targetKey);

    void runOptimize({
      environmentId: props.environmentId,
      input: {
        prompt: originalPrompt,
        ...(props.threadId === null ? {} : { threadId: props.threadId }),
        ...(props.projectId === null ? {} : { projectId: props.projectId }),
      },
    }).then(
      (result) => {
        if (requestIdRef.current !== requestId || activeTargetRef.current !== targetKey) {
          return;
        }
        setOptimizingTargetKey(null);
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: gt("Prompt optimization failed"),
            description: extractOptimizeFailureMessage(
              result.cause,
              gt("Could not optimize prompt."),
            ),
          });
          return;
        }
        const optimized = result.value.prompt.trim();
        if (optimized.length === 0 || optimized === originalPrompt.trim()) {
          return;
        }
        // Replace only if the user's draft stayed unchanged while waiting for the model.
        const applied = props.onApplyOptimizedPrompt(originalPrompt, optimized);
        if (applied) {
          setRestorableDraft((current) =>
            nextRestorablePromptDraft(current, targetKey, originalPrompt, optimized),
          );
        }
      },
      () => {
        if (requestIdRef.current !== requestId || activeTargetRef.current !== targetKey) {
          return;
        }
        setOptimizingTargetKey(null);
        toastManager.add({
          type: "error",
          title: gt("Prompt optimization failed"),
          description: gt("Could not optimize prompt."),
        });
      },
    );
  };

  const handleRestore = () => {
    if (props.disabled || isOptimizing || activeRestorable === null) return;
    const restored = props.onRestoreOriginalPrompt(activeRestorable.originalPrompt);
    if (restored) {
      setRestorableDraft(null);
    }
  };

  const optimizeLabel = isOptimizing ? gt("Optimizing prompt…") : gt("Optimize prompt");
  const restoreLabel = gt("Restore original prompt");

  return (
    <>
      {activeRestorable !== null && !isOptimizing ? (
        <SharedTooltipTrigger
          label={restoreLabel}
          render={
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={restoreLabel}
              disabled={props.disabled}
              onPointerDown={keepFocus}
              onClick={handleRestore}
              className="shrink-0"
            >
              <Undo2Icon aria-hidden="true" />
              <span>
                {gt("Restore", {
                  $context: "verb, restores the original prompt before optimization",
                })}
              </span>
            </Button>
          }
        />
      ) : null}
      <SharedTooltipTrigger
        label={optimizeLabel}
        render={
          <Button
            type="button"
            size={props.compact ? "icon-xs" : "icon-sm"}
            variant="ghost"
            aria-label={optimizeLabel}
            aria-busy={isOptimizing || undefined}
            disabled={props.disabled || isOptimizing || !hasPromptText}
            onPointerDown={keepFocus}
            onClick={handleOptimize}
            className="shrink-0"
          >
            {isOptimizing ? <Spinner aria-hidden size="sm" /> : <PencilLineIcon />}
          </Button>
        }
      />
    </>
  );
}
