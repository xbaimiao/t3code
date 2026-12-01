import { UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsageLimitsLayoutSchema = Schema.Literals(["accounts", "windows"]);
export type UsageLimitsLayout = typeof UsageLimitsLayoutSchema.Type;

const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  limitsLayout: Schema.optional(UsageLimitsLayoutSchema),
  showAntigravityClaudeGptLimits: Schema.optional(Schema.Boolean),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  writeLocalStorageValue(STORAGE_KEY, preferences, DEFAULT_PREFERENCES, UsagePagePreferencesSchema);
}

export function useUsagePagePreferences(): readonly [
  UsagePagePreferences,
  (patch: Partial<UsagePagePreferences>) => void,
] {
  const [preferences, setPreferences] = useLocalStorage(
    STORAGE_KEY,
    DEFAULT_PREFERENCES,
    UsagePagePreferencesSchema,
  );
  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    setPreferences((current) => ({ ...current, ...patch }));
  };
  return [preferences, updatePreferences] as const;
}
