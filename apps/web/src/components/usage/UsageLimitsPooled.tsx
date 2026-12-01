import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  filterVisibleUsageWindows,
  isAntigravityClaudeGptWindow,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { T, Var, useGT, useMessages } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { AlertTriangleIcon, ExternalLinkIcon, TicketIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import { useUsagePagePreferences, type UsageLimitsLayout } from "./usagePagePreferences";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt("Account {initials}", { initials: accountInitials(email) })}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt("Toggle account email visibility")}
            revealTooltip={gt("Click to reveal email")}
            hideTooltip={gt("Click to hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt("Plan", { $context: "subscription plan" })}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt("Signed in")
                : gt("Via", { $context: "signed in through a source" })
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt("Left", { $context: "remaining usage" })}>{remaining}%</Row>
        {window.resetsAt ? (
          <Row label={gt("Resets", { $context: "when the usage window resets" })}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt("Even pace")}>{gt("{timeLeft}% left by now", { timeLeft })}</Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt("Restores", { $context: "a reset credit restores part of the pool" })}>
            {gt("+{percent}% of pool", { percent: reset.restoresPercent })}
          </Row>
        ) : null}
      </div>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt("Using…") : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  showAntigravityClaudeGptLimits,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly showAntigravityClaudeGptLimits: boolean;
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    filterVisibleUsageWindows(
      pool.driver,
      displayLimitWindows(pool),
      showAntigravityClaudeGptLimits,
    ).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegmentRow({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly title: ReactNode;
}) {
  return account.redeem ? (
    <RedeemableSegmentRow account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentRowTrigger account={account} redeem={null} {...props} />
  );
}

function RedeemableSegmentRow({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentRowTrigger>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <SegmentRowTrigger redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busy || redeem.status ? (
        <span role="status" className="text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </div>
  );
}

function SegmentRowTrigger({
  account,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  title,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly title: ReactNode;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [barRef, paceMark] = usePaceMark(timeLeft);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const segmentLabel = [
    gt("{name}: {remaining}% left", {
      name:
        account.displayName ?? (account.email ? accountInitials(account.email) : account.driver),
      remaining,
    }),
    window.label,
    resetsIn,
    timeLeft === null ? null : gt("{timeLeft}% of the window left", { timeLeft }),
    credits
      ? gt(
          "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
          { count: credits },
        )
      : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover
      render={
        <button
          type="button"
          aria-label={segmentLabel}
          className="-mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 cursor-pointer flex-col gap-1.5 rounded-md px-1.5 py-1 text-start outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[popup-open]:bg-muted/50"
        />
      }
    >
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
        <span className="flex shrink-0 items-center gap-2 tabular-nums">
          {refillIn || credits ? (
            <span className="inline-flex items-center gap-1 text-2xs whitespace-nowrap text-muted-foreground">
              {refillIn ?? ""}
              {credits ? (
                <>
                  {refillIn ? <span aria-hidden>·</span> : null}
                  <span
                    aria-hidden
                    className="inline-flex items-center gap-0.5 font-semibold text-foreground"
                  >
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
          <span className="font-semibold text-foreground">{remaining}%</span>
        </span>
      </div>
      <div
        ref={barRef}
        style={paceMark?.gappedTrack}
        className="relative h-3 w-full min-w-0 rounded-sm bg-muted"
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-sm">
          {/* Clipped inside the rounded clip so the bar's own corners keep their antialiasing. */}
          <div className="absolute inset-0" style={paceMark?.gap}>
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-sm opacity-45"
              style={{ width: `${remaining}%`, backgroundColor: color }}
            />
            {remaining < 100 && reset && refillPercent > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-25"
                style={{
                  width: `${Math.min(100 - remaining, refillPercent)}%`,
                  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
                  backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
                  backgroundSize: "7px 7px",
                }}
              />
            ) : null}
          </div>
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
      </div>
    </PopoverTrigger>
  );
}

function ZeroSpendCapRow({ title }: { readonly title: ReactNode }) {
  const gt = useGT();
  return (
    <div className="flex h-8 min-w-0 items-center justify-between gap-2 rounded-md border border-dashed border-border px-2 text-xs text-muted-foreground">
      <span className="min-w-0 truncate">{title}</span>
      <span className="shrink-0 whitespace-nowrap">{gt("$0 cap")}</span>
    </div>
  );
}

function PoolSummaryStrip({
  pool,
  windows,
  now,
}: {
  readonly pool: LimitPool;
  readonly windows: readonly LimitPoolWindow[];
  readonly now: number;
}) {
  const m = useMessages();
  if (pool.accounts.length <= 1 || windows.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {windows.map((window) => {
        const details =
          pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
        const windowLabel = details?.label === null ? null : (details?.label ?? window.label);
        const nextRefill = window.resets.find(
          (reset) => reset.at > now && reset.restoresPercent > 0,
        );
        return (
          <div
            key={`${window.kind}:${window.id}`}
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-border/50 bg-muted/30 px-2.5 py-1 text-xs"
          >
            {windowLabel ? <span className="text-muted-foreground">{windowLabel}</span> : null}
            <span className="inline-flex items-center gap-1 font-semibold text-foreground tabular-nums">
              {window.remainingPercent}%{window.pace ? <PaceIcon pace={window.pace} /> : null}
            </span>
            {nextRefill ? (
              <span className="text-muted-foreground tabular-nums">
                <T context="usage limit refill">
                  <span className="font-medium text-foreground">
                    ↻ +<Var>{nextRefill.restoresPercent}</Var>%
                  </span>{" "}
                  in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
                </T>
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function AccountLimitCard({
  account,
  pool,
  windows,
  color,
  now,
}: {
  readonly account: LimitAccount;
  readonly pool: LimitPool;
  readonly windows: readonly LimitPoolWindow[];
  readonly color: string;
  readonly now: number;
}) {
  const m = useMessages();
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border/60 p-4">
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/50 pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <AccountAvatar account={account} />
          <AccountName
            account={account}
            className="min-w-0 truncate text-sm font-medium text-foreground"
          />
        </div>
        {account.plan ? (
          <span className="shrink-0 truncate text-xs text-muted-foreground">{account.plan}</span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        {windows.map((window) => {
          const member = window.columns.find((entry) => entry.account.key === account.key);
          const reset = window.resets.find((entry) => entry.member.account.key === account.key);
          const details =
            pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
          const windowLabel = details?.label ?? window.label;
          if (member?.window) {
            return (
              <div key={`${window.kind}:${window.id}`} className="flex min-w-0 flex-col gap-0.5">
                <PoolSegmentRow
                  account={account}
                  window={member.window}
                  reset={reset}
                  refillPercent={member.refillPercent}
                  color={color}
                  now={now}
                  title={windowLabel}
                />
                {details?.description ? (
                  <p className="text-2xs text-muted-foreground">{details.description}</p>
                ) : null}
              </div>
            );
          }
          if (window.kind === "monthly" && account.limits.zeroSpendCap) {
            return <ZeroSpendCapRow key={`${window.kind}:${window.id}`} title={windowLabel} />;
          }
          return null;
        })}
      </div>
    </div>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const m = useMessages();
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border/60 p-4">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          {label !== null ? (
            <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
          ) : null}
          <span className="flex items-baseline gap-1.5">
            <span className="text-2xl font-semibold text-foreground tabular-nums">
              {pool.remainingPercent}%
            </span>
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>
                <T context="remaining usage percentage">left</T>
              </span>
              {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
            </span>
          </span>
        </div>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{nextRefill.restoresPercent}</Var>%
              </span>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2 border-t border-border/50 pt-2.5">
        {pool.columns.map((member) =>
          member.window ? (
            <PoolSegmentRow
              key={member.account.key}
              account={member.account}
              window={member.window}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              title={<AccountName account={member.account} />}
            />
          ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
            <ZeroSpendCapRow
              key={member.account.key}
              title={<AccountName account={member.account} />}
            />
          ) : null,
        )}
      </div>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}

function LimitsLayoutToggle({
  value,
  onChange,
}: {
  readonly value: UsageLimitsLayout;
  readonly onChange: (value: UsageLimitsLayout) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      aria-label={gt("Limits layout")}
      variant="segmented"
      value={[value]}
      onValueChange={(next) => {
        const selected = next[0];
        if (selected === "accounts" || selected === "windows") onChange(selected);
      }}
    >
      <Toggle value="accounts">{gt("By account")}</Toggle>
      <Toggle value="windows">{gt("By window")}</Toggle>
    </ToggleGroup>
  );
}

function PoolSection({
  pool,
  now,
  layout,
  showAntigravityClaudeGptLimits,
  onShowAntigravityClaudeGptLimitsChange,
  layoutControl,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly layout: UsageLimitsLayout;
  readonly showAntigravityClaudeGptLimits: boolean;
  readonly onShowAntigravityClaudeGptLimitsChange: (show: boolean) => void;
  readonly layoutControl?: ReactNode;
}) {
  const gt = useGT();
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const allWindows = displayLimitWindows(pool);
  const hasClaudeGptToggle =
    pool.driver === "antigravity" && allWindows.some(isAntigravityClaudeGptWindow);
  const windows = filterVisibleUsageWindows(
    pool.driver,
    allWindows,
    showAntigravityClaudeGptLimits,
  );
  const m = useMessages();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ProviderInstanceIcon
            driverKind={pool.driver}
            displayName={label}
            indicatorBackground="var(--background)"
            className="size-5"
            iconClassName="size-4 text-foreground/80"
          />
          {label}
        </h2>
        {hasClaudeGptToggle || layoutControl ? (
          <div className="flex flex-wrap items-center gap-3">
            {hasClaudeGptToggle ? (
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
                <Switch
                  size="sm"
                  checked={showAntigravityClaudeGptLimits}
                  onCheckedChange={onShowAntigravityClaudeGptLimitsChange}
                  aria-label={gt("Show Claude & GPT limits")}
                />
                <span>{gt("Claude & GPT")}</span>
              </label>
            ) : null}
            {layoutControl}
          </div>
        ) : null}
      </div>
      {windows.length === 0 ? (
        hasClaudeGptToggle && !showAntigravityClaudeGptLimits ? (
          <p className="text-xs text-muted-foreground">
            <T>Claude & GPT limits are hidden.</T>
          </p>
        ) : null
      ) : layout === "accounts" ? (
        <>
          <PoolSummaryStrip pool={pool} windows={windows} now={now} />
          <div
            className={cn(
              "grid gap-3",
              pool.accounts.length > 1 ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1",
            )}
          >
            {pool.accounts.map((account) => (
              <AccountLimitCard
                key={account.key}
                account={account}
                pool={pool}
                windows={windows}
                color={normalizeProviderAccentColor(account.accentColor) ?? color}
                now={now}
              />
            ))}
          </div>
        </>
      ) : (
        <div
          className={cn(
            "grid gap-3",
            windows.length > 1 ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1",
          )}
        >
          {windows.map((window) => {
            const details =
              pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
            return (
              <PoolWindowCard
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={color}
                now={now}
                label={details?.label}
                description={details?.description}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const [preferences, updatePreferences] = useUsagePagePreferences();
  const limitsLayout: UsageLimitsLayout = preferences.limitsLayout ?? "accounts";
  const showAntigravityClaudeGptLimits = preferences.showAntigravityClaudeGptLimits !== false;
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const hasLayoutChoice = pools.some(
    (pool) =>
      pool.accounts.length > 1 ||
      filterVisibleUsageWindows(
        pool.driver,
        displayLimitWindows(pool),
        showAntigravityClaudeGptLimits,
      ).length > 1,
  );
  const layoutToggle = hasLayoutChoice ? (
    <LimitsLayoutToggle
      value={limitsLayout}
      onChange={(nextLayout) => updatePreferences({ limitsLayout: nextLayout })}
    />
  ) : null;
  return (
    <div className="flex flex-col gap-8">
      {pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      {pools.length > 1 && layoutToggle ? (
        <div className="flex justify-end">{layoutToggle}</div>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <Fragment key={pool.driver}>
            <PoolSection
              pool={pool}
              now={now}
              layout={limitsLayout}
              showAntigravityClaudeGptLimits={showAntigravityClaudeGptLimits}
              onShowAntigravityClaudeGptLimitsChange={(show) =>
                updatePreferences({ showAntigravityClaudeGptLimits: show })
              }
              layoutControl={pools.length === 1 ? layoutToggle : undefined}
            />
          </Fragment>
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              showAntigravityClaudeGptLimits={showAntigravityClaudeGptLimits}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {gt("{remaining}% left", { remaining: remainingPercent(window) })}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-xs text-muted-foreground">
                  <T>View usage in ChatGPT with your connected account.</T>
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            {gt("Manage usage")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
