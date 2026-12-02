import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";
import { sanitizePromptSuggestion } from "./textGenerationUtils.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

it.effect("generates and sanitizes prompt suggestions via fromRunner", () =>
  Effect.gen(function* () {
    let seenPrompt = "";
    const textGeneration = fromRunner("Stub", (request) => {
      seenPrompt = request.prompt;
      return decodeJsonReply(
        request,
        "Stub",
        JSON.stringify({ suggestion: '  "运行单元测试并检查失败项"\n' }),
      );
    });

    const result = yield* textGeneration.generatePromptSuggestion({
      cwd: process.cwd(),
      projectTitle: "T3 Code",
      conversation: "User:\n帮我修一下登录 bug\n\nAssistant:\n已修复登录 token 刷新问题。",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-mini",
      },
    });

    assert.strictEqual(result.suggestion, "运行单元测试并检查失败项");
    assert.isTrue(seenPrompt.includes("Project: T3 Code"));
    assert.isTrue(seenPrompt.includes("已修复登录 token 刷新问题。"));
  }),
);

it.effect("generates prompt optimizations preserving prompt and context via fromRunner", () =>
  Effect.gen(function* () {
    let seenPrompt = "";
    const textGeneration = fromRunner("Stub", (request) => {
      seenPrompt = request.prompt;
      return decodeJsonReply(
        request,
        "Stub",
        JSON.stringify({
          prompt: "  请排查 @apps/server/src/auth.ts 中的登录报错并补充单元测试。\n",
        }),
      );
    });

    const result = yield* textGeneration.generatePromptOptimization({
      cwd: process.cwd(),
      projectTitle: "T3 Code",
      prompt: "帮我修 @apps/server/src/auth.ts 登录报错，加测试",
      conversation: "User:\n登录失败\n\nAssistant:\n可能是 token 校验异常。",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-mini",
      },
    });

    assert.strictEqual(
      result.prompt,
      "请排查 @apps/server/src/auth.ts 中的登录报错并补充单元测试。",
    );
    assert.isTrue(seenPrompt.includes("BEGIN RECENT CONVERSATION"));
    assert.isTrue(seenPrompt.includes("@apps/server/src/auth.ts"));
    assert.isTrue(seenPrompt.includes("t3-context://"));
  }),
);

it("sanitizes prompt suggestions for quotes, placeholders, delegated prefixes, and length", () => {
  assert.strictEqual(sanitizePromptSuggestion('  "Add unit tests"  '), "Add unit tests");
  assert.strictEqual(sanitizePromptSuggestion("「补充边界测试」"), "补充边界测试");
  assert.strictEqual(sanitizePromptSuggestion("Run\n\nthe   tests"), "Run the tests");
  assert.strictEqual(sanitizePromptSuggestion("suggestion"), "");
  assert.strictEqual(sanitizePromptSuggestion("Delegated task completed: build"), "");
  assert.strictEqual(sanitizePromptSuggestion("   "), "");
  const emoji = "🚀";
  const longWithEmoji = `${"a".repeat(159)}${emoji}tail`;
  const truncated = sanitizePromptSuggestion(longWithEmoji);
  assert.isBelow(truncated.length, 161);
  // Must not leave a lone high surrogate at the end.
  assert.isFalse(
    truncated.charCodeAt(truncated.length - 1) >= 0xd800 &&
      truncated.charCodeAt(truncated.length - 1) <= 0xdbff,
  );
});
