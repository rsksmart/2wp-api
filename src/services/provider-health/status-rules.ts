import {HealthFailureReason} from './provider-health-check';

/** Failed checks in a row that turn an up provider down. */
export const DOWN_AFTER_FAILURES = 3;

/** Successful checks in a row that turn a down provider up. */
export const UP_AFTER_SUCCESSES = 2;

export type ProviderHealthStatus = 'up' | 'down';

/** What one check found. */
export interface CheckOutcome {
  /** Why the check failed; `null` when it passed. */
  reason: HealthFailureReason | null;
  /** How long the check took, in milliseconds. */
  durationMs: number;
  /** When the check ended. */
  checkedAt: Date;
}

/**
 * A provider's health state, as the store keeps it between checks. `status` is
 * the up or down value; the rest is what the next check needs to decide it.
 */
export interface ProviderHealthState {
  status: ProviderHealthStatus;
  /** When `status` last changed. */
  since: Date;
  /** Why the provider is down; `null` while it is up. */
  reason: HealthFailureReason | null;
  /** How long the last check took, in milliseconds. */
  durationMs: number;
  /** When the last check ended. */
  checkedAt: Date;
  /**
   * Checks in a row that disagree with `status`: failures while it is up,
   * successes while it is down.
   */
  opposingStreak: number;
}

/**
 * The next state of a provider whose check already applied the rules: the
 * status follows the outcome at once.
 *
 * @param previous - The state before this check; `undefined` for the first one.
 * @param outcome - What this check found.
 * @returns The state after this check.
 */
export function settledState(
  previous: ProviderHealthState | undefined,
  outcome: CheckOutcome,
): ProviderHealthState {
  const {reason, durationMs, checkedAt} = outcome;
  const status: ProviderHealthStatus = reason === null ? 'up' : 'down';
  return {
    status,
    since: previous?.status === status ? previous.since : checkedAt,
    reason,
    durationMs,
    checkedAt,
    opposingStreak: 0,
  };
}

/**
 * Works out a provider's next state from its previous state and the outcome of
 * one more check.
 *
 * The first check sets the status directly, so a provider that is down when
 * the API starts is reported down at once. After that the status changes only
 * after {@link DOWN_AFTER_FAILURES} failed or {@link UP_AFTER_SUCCESSES}
 * successful checks in a row, so one slow answer does not flip it back and
 * forth.
 *
 * While a down provider is recovering, the reason it went down is kept until
 * it is up again.
 *
 * @param previous - The state before this check; `undefined` for the first one.
 * @param outcome - What this check found.
 * @returns The state after this check.
 */
export function nextState(
  previous: ProviderHealthState | undefined,
  outcome: CheckOutcome,
): ProviderHealthState {
  const {reason, durationMs, checkedAt} = outcome;
  const observed: ProviderHealthStatus = reason === null ? 'up' : 'down';
  if (!previous) {
    return {status: observed, since: checkedAt, reason, durationMs, checkedAt, opposingStreak: 0};
  }

  const opposingStreak = observed === previous.status ? 0 : previous.opposingStreak + 1;
  const threshold = observed === 'down' ? DOWN_AFTER_FAILURES : UP_AFTER_SUCCESSES;
  const isStatusChange = opposingStreak >= threshold;
  const status = isStatusChange ? observed : previous.status;
  return {
    status,
    since: isStatusChange ? checkedAt : previous.since,
    reason: status === 'up' ? null : reason ?? previous.reason,
    durationMs,
    checkedAt,
    opposingStreak: isStatusChange ? 0 : opposingStreak,
  };
}
