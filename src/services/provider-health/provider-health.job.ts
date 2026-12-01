import {LifeCycleObserver} from '@loopback/core';
import {
  PROVIDER_HEALTH_CHECK_INTERVAL_MS,
  PROVIDER_HEALTH_CHECK_TIMEOUT_MS,
} from '../../config/resource-budgets';
import {getLogger, Logger} from '../../utils/logger';
import {failureReason} from './failure-reason';
import {HealthFailureReason, ProviderHealthCheck} from './provider-health-check';
import {ProviderHealthStore} from './provider-health.store';
import {
  nextState,
  ProviderHealthState,
  ProviderHealthStatus,
  settledState,
} from './status-rules';
import {withinTimeLimit} from './time-limit';

/**
 * Checks every provider on a timer and stores the result, so `/health` can
 * report provider health without contacting any provider.
 *
 * The first round runs as soon as the job starts, then one round every
 * interval. Each check gets its own time limit; a check still running when the
 * limit passes is counted as a `timeout` failure and left to finish on its own.
 * The up/down rules are applied to each result, except for a check that
 * applies them itself and finished in time.
 * A status change is logged once, not on every check.
 */
export class ProviderHealthJob implements LifeCycleObserver {
  logger: Logger;
  private timer?: ReturnType<typeof setInterval>;
  private roundInProgress?: Promise<void>;

  /**
   * @param checks - One check per provider.
   * @param store - Where each provider's health is kept.
   * @param intervalMs - Time between rounds, in milliseconds; `0` turns the
   * job off.
   * @param timeoutMs - Longest time one check may take, in milliseconds.
   */
  constructor(
    private readonly checks: readonly ProviderHealthCheck[],
    private readonly store: ProviderHealthStore,
    private readonly intervalMs = PROVIDER_HEALTH_CHECK_INTERVAL_MS,
    private readonly timeoutMs = PROVIDER_HEALTH_CHECK_TIMEOUT_MS,
  ) {
    this.logger = getLogger('provider-health-job');
  }

  /**
   * Runs the first round now and schedules the rest. Does nothing when the
   * interval is `0`.
   */
  start(): void {
    if (this.intervalMs === 0) {
      this.logger.info({event: 'provider_health_job_off'}, 'Provider health checks are off');
      return;
    }
    if (this.timer) {
      return;
    }
    this.logger.info(
      {
        event: 'provider_health_job_started',
        intervalMs: this.intervalMs,
        providers: this.checks.map(check => check.provider),
      },
      'Provider health checks started',
    );
    this.runRound().catch(err => this.logRoundFailure(err));
    this.timer = setInterval(() => {
      this.runRound().catch(err => this.logRoundFailure(err));
    }, this.intervalMs);
    // The job must never be what keeps the process alive.
    this.timer.unref();
  }

  /** Stops scheduling rounds. A round already running finishes on its own. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Checks every provider once and stores the results.
   *
   * @returns Resolves once every result is stored. While a round is running,
   * returns that round instead of starting another one.
   */
  runRound(): Promise<void> {
    if (!this.roundInProgress) {
      this.roundInProgress = Promise.all(
        this.checks.map(check => this.refreshProviderHealth(check)),
      )
        .then(() => undefined)
        .finally(() => {
          this.roundInProgress = undefined;
        });
    }
    return this.roundInProgress;
  }

  /** Runs one check within the time limit and stores what it found. */
  private async refreshProviderHealth(check: ProviderHealthCheck): Promise<void> {
    const startedAt = Date.now();
    let reason: HealthFailureReason | null = null;
    let error: unknown;
    let finished = false;
    const timeLimit = new AbortController();
    // Async, so a check that throws instead of rejecting is still recorded.
    const work = (async () => check.check(timeLimit.signal))();
    // Registered before the time limit's own handlers, so it has run by the
    // time a result from `work` reaches the catch below.
    const markFinished = () => {
      finished = true;
    };
    work.then(markFinished, markFinished);
    try {
      await withinTimeLimit(work, this.timeoutMs, 'The check');
    } catch (err) {
      error = err;
      reason = failureReason(err);
    }
    if (!finished) {
      timeLimit.abort();
    }
    const checkedAt = new Date();
    const previous = this.store.get(check.provider);
    const outcome = {reason, durationMs: checkedAt.getTime() - startedAt, checkedAt};
    const state =
      check.appliesOwnRules && finished
        ? settledState(previous, outcome)
        : nextState(previous, outcome);
    this.store.set(check.provider, state);
    // Before its first check, a provider counts as up, so only a provider
    // that starts out down is logged.
    this.logIfStatusChanged(check.provider, previous?.status ?? 'up', state, error);
  }

  private logIfStatusChanged(
    provider: string,
    before: ProviderHealthStatus,
    state: ProviderHealthState,
    error: unknown,
  ): void {
    if (state.status === before) {
      return;
    }
    if (state.status === 'down') {
      this.logger.warn(
        {event: 'provider_down', provider, reason: state.reason, err: error as Error},
        'Provider is down',
      );
    } else {
      this.logger.info({event: 'provider_up', provider}, 'Provider is up again');
    }
  }

  /** A round should never reject; if one does, log it rather than leave it unhandled. */
  private logRoundFailure(err: unknown): void {
    this.logger.error(
      {event: 'provider_health_round_failed', err: err as Error},
      'Provider health round failed',
    );
  }
}
