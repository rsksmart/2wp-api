import {ethers} from 'ethers';
import * as constants from '../../constants';
import {
  BoundedJsonRequest,
  fetchJsonWithBudget,
} from '../../utils/bounded-http-client';
import {getLogger, Logger} from '../../utils/logger';
import {flyoverLpPermits} from '../../utils/provider-permits';
import {failureReason} from './failure-reason';
import {
  HealthFailureReason,
  ProviderCheckFailure,
  ProviderHealthCheck,
} from './provider-health-check';
import {LiquidityProviderHealthEntry, ProviderHealthStore} from './provider-health.store';
import {CheckOutcome, nextState} from './status-rules';
import {withinTimeLimit} from './time-limit';

// From @rsksmart/flyover-sdk 1.9.1. The SDK itself breaks on our ethers v6.
export const FLYOVER_DISCOVERY_ADDRESSES: Readonly<Record<string, string>> = {
  [constants.NETWORK_MAINNET]: '0x9a48c6b18aa000d0bd35d55616bcc98ad3553e7a',
  [constants.NETWORK_TESTNET]: '0xE8610c632c4219b0245b39d5Cd216A31F491d919',
};

const DISCOVERY_ABI = [
  'function getProviders() view returns (tuple(uint256 id, address providerAddress, bool status, uint8 providerType, string name, string apiBaseUrl)[])',
];

// Discovery + one LP call must stay under the job's 10 s limit per check.
export const FLYOVER_DISCOVERY_TIMEOUT_MS = 4_000;

export const LIQUIDITY_PROVIDER_CHECK_TIMEOUT_MS = 5_000;

/** How long the last LP list read is used while discovery keeps failing. */
export const FLYOVER_DISCOVERY_MAX_AGE_MS = 10 * 60_000;

const MAX_LIQUIDITY_PROVIDER_HEALTH_BYTES = 16 * 1024;

export interface DiscoveredLiquidityProvider {
  id: bigint;
  name: string;
  /** Registered by the LP, so untrusted. */
  apiBaseUrl: string;
  /** Whether the LP is enabled. */
  status: boolean;
}

export interface DiscoveryContract {
  getProviders(): Promise<DiscoveredLiquidityProvider[]>;
}

type FetchJson = <T>(req: BoundedJsonRequest) => Promise<T>;

export function flyoverDiscoveryAddress(env = process.env): string | undefined {
  return (
    // `||`, not `??`: an empty variable, as .env templates leave it, means unset.
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    env.FLYOVER_DISCOVERY_ADDRESS ||
    FLYOVER_DISCOVERY_ADDRESSES[env.NETWORK ?? constants.NETWORK_TESTNET]
  );
}

export function flyoverDiscoveryContract(
  provider: ethers.Provider,
  address: string | undefined,
): DiscoveryContract | undefined {
  return address
    ? (new ethers.Contract(address, DISCOVERY_ABI, provider) as unknown as DiscoveryContract)
    : undefined;
}

/**
 * Flyover is up while at least one enabled LP is up, since the UI can then
 * still get a quote. Each LP follows the up/down rules, so Flyover takes its
 * status from theirs rather than having the rules applied to it again.
 */
export class FlyoverHealthCheck implements ProviderHealthCheck {
  readonly provider = 'flyover';
  readonly appliesOwnRules = true;
  logger: Logger;
  private lastDiscovered?: {liquidityProviders: DiscoveredLiquidityProvider[]; readAt: number};
  private discoveryFailing = false;

  constructor(
    private readonly discovery: DiscoveryContract | undefined,
    private readonly store: ProviderHealthStore,
    private readonly fetchJson: FetchJson = fetchJsonWithBudget,
  ) {
    this.logger = getLogger('flyover-health-check');
  }

  async check(signal?: AbortSignal): Promise<void> {
    const liquidityProviders = (await this.discover()).filter(lp => lp.status);
    if (liquidityProviders.length === 0) {
      throwIfTooLate(signal);
      this.store.setLiquidityProviders(this.provider, []);
      throw new ProviderCheckFailure(
        'no_capacity',
        'No enabled Flyover liquidity provider is registered',
      );
    }

    const outcomes = await Promise.all(
      liquidityProviders.map(lp => this.checkLiquidityProvider(lp)),
    );
    throwIfTooLate(signal);
    const states = this.storeLiquidityProviders(liquidityProviders, outcomes);

    if (states.some(lp => lp.status === 'up')) {
      return;
    }
    const reasons = new Set(states.map(lp => lp.reason));
    const reason: HealthFailureReason =
      reasons.size === 1 ? (states[0].reason ?? 'error') : 'error';
    throw new ProviderCheckFailure(
      reason,
      `None of the ${liquidityProviders.length} Flyover liquidity providers is up`,
    );
  }

  /**
   * Falls back to the last list read, so a short RSK node outage does not hide
   * LPs. Past {@link FLYOVER_DISCOVERY_MAX_AGE_MS} that list may no longer
   * match the registered LPs, so the discovery error is passed on instead.
   */
  private async discover(): Promise<DiscoveredLiquidityProvider[]> {
    if (!this.discovery) {
      throw new ProviderCheckFailure(
        'error',
        'No Flyover discovery address is configured for this network',
      );
    }
    let liquidityProviders: DiscoveredLiquidityProvider[];
    try {
      liquidityProviders = await withinTimeLimit(
        this.discovery.getProviders(),
        FLYOVER_DISCOVERY_TIMEOUT_MS,
        'Flyover discovery',
      );
    } catch (err) {
      if (!this.discoveryFailing) {
        this.discoveryFailing = true;
        this.logger.warn(
          {event: 'flyover_discovery_failed', err: err as Error},
          'Flyover discovery is failing',
        );
      }
      const last = this.lastDiscovered;
      if (!last || Date.now() - last.readAt >= FLYOVER_DISCOVERY_MAX_AGE_MS) {
        throw err;
      }
      return last.liquidityProviders;
    }
    if (this.discoveryFailing) {
      this.discoveryFailing = false;
      this.logger.info({event: 'flyover_discovery_recovered'}, 'Flyover discovery works again');
    }
    this.lastDiscovered = {liquidityProviders, readAt: Date.now()};
    return liquidityProviders;
  }

  private async checkLiquidityProvider(
    lp: DiscoveredLiquidityProvider,
  ): Promise<CheckOutcome> {
    const startedAt = Date.now();
    let reason: HealthFailureReason | null = null;
    try {
      const body = await this.fetchJson<{status?: unknown}>({
        url: healthUrl(lp.apiBaseUrl),
        operation: 'flyover.lp_health',
        timeoutMs: LIQUIDITY_PROVIDER_CHECK_TIMEOUT_MS,
        maxResponseBytes: MAX_LIQUIDITY_PROVIDER_HEALTH_BYTES,
        // The next round is the retry.
        maxRetries: 0,
        permits: flyoverLpPermits,
        // The URL is registered by the LP, so it must not reach internal hosts.
        publicOnly: true,
      });
      // The LP server answers 200 with `degraded` when a dependency is down.
      if (body?.status !== 'ok') {
        reason = 'error';
      }
    } catch (err) {
      reason = failureReason(err);
    }
    const checkedAt = new Date();
    return {reason, durationMs: checkedAt.getTime() - startedAt, checkedAt};
  }

  private storeLiquidityProviders(
    liquidityProviders: DiscoveredLiquidityProvider[],
    outcomes: CheckOutcome[],
  ): LiquidityProviderHealthEntry[] {
    const previous = new Map(
      this.store.getLiquidityProviders(this.provider).map(lp => [lp.id, lp]),
    );
    const states = liquidityProviders.map((lp, i): LiquidityProviderHealthEntry => {
      const id = Number(lp.id);
      return {id, name: lp.name, ...nextState(previous.get(id), outcomes[i])};
    });
    this.store.setLiquidityProviders(this.provider, states);
    return states;
  }
}

/**
 * The job has already reported this round as a timeout once `signal` is
 * aborted; a late write would contradict it.
 */
function throwIfTooLate(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ProviderCheckFailure('timeout', 'The Flyover check ran past the job limit');
  }
}

function healthUrl(apiBaseUrl: string): string {
  const url = new URL(apiBaseUrl);
  // A query or fragment would keep `/health` out of the requested path.
  if (url.protocol !== 'https:' || url.search || url.hash) {
    throw new ProviderCheckFailure(
      'error',
      'The LP API base URL must be https, without a query or fragment',
    );
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/health`;
  return url.toString();
}
