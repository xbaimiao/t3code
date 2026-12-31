import type { SpeechCustomEndpointSettings } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";

/** 自定义语音转写接口在环境状态中上报的固定模型标识。 */
export const CUSTOM_SPEECH_MODEL_ID = "custom-endpoint";

const TRANSCRIPTION_PATH_SUFFIX = "/audio/transcriptions";
const CUSTOM_TRANSCRIPTION_TIMEOUT = "2 minutes";

export type CustomSpeechEndpointFailureReason =
  | "invalid-url"
  | "missing-http-client"
  | "unreadable-key"
  | "rejected-key"
  | "http-status"
  | "invalid-response"
  | "timeout"
  | "unreachable"
  | "streaming-unsupported";

/**
 * 自定义语音转写接口的结构化错误，仅携带安全的状态码与错误分类，
 * 避免向 HTTP 响应或客户端泄漏原始 API Key、鉴权头或内部敏感 URL。
 */
export class CustomSpeechEndpointError extends Schema.TaggedError<CustomSpeechEndpointError>()(
  "CustomSpeechEndpointError",
  {
    reason: Schema.Literals([
      "invalid-url",
      "missing-http-client",
      "unreadable-key",
      "rejected-key",
      "http-status",
      "invalid-response",
      "timeout",
      "unreachable",
      "streaming-unsupported",
    ]),
    status: Schema.optional(Schema.Number),
    code: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return describeCustomSpeechEndpointFailure(this) ?? "Custom transcription failed.";
  }
}

const isCustomSpeechEndpointError = Schema.is(CustomSpeechEndpointError);

/**
 * 判断自定义语音转写接口是否已激活。
 * 仅当开关打开且 baseUrl 与 model 均非空时返回 true。
 */
export function isCustomSpeechEndpointActive(
  config: SpeechCustomEndpointSettings | undefined,
): boolean {
  if (!config) return false;
  return config.enabled && config.baseUrl.trim().length > 0 && config.model.trim().length > 0;
}

/**
 * 规范化自定义语音转写接口地址：
 * - 去除末尾多余斜杠；
 * - 若路径尚未以 `/audio/transcriptions` 结尾，则自动拼接 `/audio/transcriptions`；
 * - 同时兼容 `http://127.0.0.1:11435/v1` 与 `http://127.0.0.1:11435/v1/audio/transcriptions`。
 */
export function resolveCustomSpeechTranscriptionUrl(baseUrl: string): string {
  const url = new URL(baseUrl.trim());
  const normalizedPathname = url.pathname.replace(/\/+$/, "");
  url.pathname = normalizedPathname.endsWith(TRANSCRIPTION_PATH_SUFFIX)
    ? normalizedPathname
    : `${normalizedPathname}${TRANSCRIPTION_PATH_SUFFIX}`;
  return url.toString();
}

/** 提取底层网络/TLS 异常中的安全错误码（例如 ECONNREFUSED、SELF_SIGNED_CERT_IN_CHAIN）。 */
function extractSafeNodeErrorCode(cause: unknown): string | undefined {
  let current = cause;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /^[A-Z0-9_]{1,64}$/.test(current.code)
    ) {
      return current.code;
    }
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
}

/**
 * 将自定义转写接口的异常转换为可安全返回给前端的提示文本，
 * 绝不透出密钥、请求头、响应正文或可能含敏感信息的 URL。
 */
export function describeCustomSpeechEndpointFailure(error: unknown): string | undefined {
  if (isCustomSpeechEndpointError(error)) {
    switch (error.reason) {
      case "invalid-url":
        return "The custom transcription endpoint URL is invalid. Check it in Settings → Voice.";
      case "missing-http-client":
        return "HTTP client is unavailable for custom transcription.";
      case "unreadable-key":
        return "Couldn't read the custom transcription API key. Unlock the secret vault or update the key in Settings → Voice.";
      case "rejected-key":
        return error.status === undefined
          ? "The custom transcription endpoint rejected the API key. Check it in Settings → Voice."
          : `The custom transcription endpoint rejected the API key (HTTP ${error.status}). Check it in Settings → Voice.`;
      case "http-status":
        return error.status === undefined
          ? "The custom transcription endpoint rejected the request."
          : `The custom transcription endpoint answered with HTTP ${error.status}.`;
      case "invalid-response":
        return "The custom transcription endpoint returned an unexpected response.";
      case "timeout":
        return "The custom transcription request timed out. Try again or check the endpoint.";
      case "unreachable":
        if (error.code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(error.code)) {
          return `The custom transcription endpoint's TLS certificate is not trusted (${error.code}).`;
        }
        return error.code === undefined
          ? "Could not reach the custom transcription endpoint. Check the endpoint URL and try again."
          : `Could not reach the custom transcription endpoint (${error.code}).`;
      case "streaming-unsupported":
        return "Live streaming transcription is not supported when using a custom transcription endpoint.";
    }
  }
  if (HttpClientError.isHttpClientError(error)) {
    if (error.reason._tag === "StatusCodeError") {
      return `The custom transcription endpoint answered with HTTP ${error.reason.response.status}.`;
    }
    if (error.reason._tag === "TransportError") {
      const code = extractSafeNodeErrorCode(error.reason.cause);
      return code === undefined
        ? "Could not reach the custom transcription endpoint. Check the endpoint URL and try again."
        : `Could not reach the custom transcription endpoint (${code}).`;
    }
  }
  return undefined;
}

/** 解析可选的自定义转写 API Key；未配置时返回 undefined，不附带 Authorization 请求头。 */
const resolveOptionalApiKey = Effect.fn("SpeechCustomEndpoint.resolveOptionalApiKey")(function* (
  apiKey: SpeechCustomEndpointSettings["apiKey"],
  resolver: Option.Option<SecretResolver.SecretResolver["Service"]>,
) {
  if (isSecretReference(apiKey)) {
    if (Option.isNone(resolver)) {
      return yield* new CustomSpeechEndpointError({ reason: "unreadable-key" });
    }
    yield* resolver.value.invalidate([apiKey]);
    const resolved = yield* requireSettingsSecret(resolver.value, apiKey).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to resolve custom speech endpoint API key", { cause }),
      ),
      Effect.mapError(() => new CustomSpeechEndpointError({ reason: "unreadable-key" })),
    );
    const trimmed = resolved.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const trimmed = apiKey.trim();
  return trimmed.length > 0 ? trimmed : undefined;
});

/**
 * 将 WAV 音频以 multipart/form-data 上传到自定义 OpenAI 兼容 `/audio/transcriptions` 接口。
 * 禁用重定向与 Trace 透传，应用 2 分钟超时，并对结果执行词典别名替换与可选口语填充词清理。
 */
export const transcribeWithCustomEndpoint = Effect.fn("SpeechCustomEndpoint.transcribe")(
  function* (input: {
    readonly wavBytes: Uint8Array;
    readonly config: SpeechCustomEndpointSettings;
    readonly options: SpeechTranscriptionOptions;
    readonly http: HttpClient.HttpClient;
    readonly resolver: Option.Option<SecretResolver.SecretResolver["Service"]>;
  }) {
    const endpointUrl = yield* Effect.try({
      try: () => resolveCustomSpeechTranscriptionUrl(input.config.baseUrl),
      catch: () => new CustomSpeechEndpointError({ reason: "invalid-url" }),
    });
    const apiKey = yield* resolveOptionalApiKey(input.config.apiKey, input.resolver);

    const fileBytes =
      input.wavBytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(
            input.wavBytes.buffer,
            input.wavBytes.byteOffset,
            input.wavBytes.byteLength,
          )
        : Uint8Array.from(input.wavBytes);
    const audioFile = new File([fileBytes], "dictation.wav", { type: "audio/wav" });

    const form = new FormData();
    form.set("model", input.config.model.trim());
    if (input.options.speechLanguage !== "auto") {
      form.set("language", input.options.speechLanguage);
    }
    form.set("file", audioFile);

    let request = HttpClientRequest.post(endpointUrl).pipe(HttpClientRequest.bodyFormData(form));
    if (apiKey !== undefined) {
      request = request.pipe(HttpClientRequest.bearerToken(Redacted.make(apiKey)));
    }

    const response = yield* input.http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError((error) => {
        const code =
          HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError"
            ? extractSafeNodeErrorCode(error.reason.cause)
            : extractSafeNodeErrorCode(error);
        return new CustomSpeechEndpointError({
          reason: "unreachable",
          ...(code !== undefined ? { code } : {}),
        });
      }),
      Effect.timeoutOrElse({
        duration: CUSTOM_TRANSCRIPTION_TIMEOUT,
        orElse: () => Effect.fail(new CustomSpeechEndpointError({ reason: "timeout" })),
      }),
    );

    if (response.status === 401 || response.status === 403) {
      // 非 2xx 响应先安全排空响应体再返回错误，避免底层 HTTP 连接句柄延迟释放。
      yield* response.text.pipe(Effect.timeout("2 seconds"), Effect.ignore);
      return yield* new CustomSpeechEndpointError({
        reason: "rejected-key",
        status: response.status,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      yield* response.text.pipe(Effect.timeout("2 seconds"), Effect.ignore);
      return yield* new CustomSpeechEndpointError({
        reason: "http-status",
        status: response.status,
      });
    }

    const { text } = yield* HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)(
      response,
    ).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Custom speech endpoint returned an unexpected response", { cause }),
      ),
      Effect.mapError(() => new CustomSpeechEndpointError({ reason: "invalid-response" })),
    );

    const corrected = applySpeechAliases(text, input.options.speechCustomWords);
    const language =
      input.options.speechLanguage === "auto" ? undefined : input.options.speechLanguage;
    return (
      input.options.speechRemoveFillerWords
        ? removeSpeechFillerWords(corrected, language, input.options.speechCorrectionWord)
        : corrected
    ).trim();
  },
);
