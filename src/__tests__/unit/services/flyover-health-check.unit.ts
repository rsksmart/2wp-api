import {expect, sinon} from '@loopback/testlab';
import {
  BoundedJsonRequest,
  ProviderHttpStatusError,
  ProviderTimeoutError,
} from '../../../utils/bounded-http-client';
import {
  DiscoveredLiquidityProvider,
  DOWN_AFTER_FAILURES,
  FLYOVER_DISCOVERY_ADDRESSES,
  FLYOVER_DISCOVERY_MAX_AGE_MS,
  flyoverDiscoveryAddress,
  FlyoverHealthCheck,
  LIQUIDITY_PROVIDER_CHECK_TIMEOUT_MS,
  ProviderCheckFailure,
  ProviderHealthStore,
} from '../../../services/provider-health';
import {flyoverLpPermits} from '../../../utils/provider-permits';

const LP_1: DiscoveredLiquidityProvider = {
  id: 1n,
  name: 'Default Provider',
  apiBaseUrl: 'https://lps.example.com',
  status: true,
};
const LP_2: DiscoveredLiquidityProvider = {
  id: 2n,
  name: 'Teks',
  apiBaseUrl: 'https://lps.other.example/',
  status: true,
};

const OK = {status: 'ok'};
const DEGRADED = {status: 'degraded'};

describe('Flyover health check', () => {
  let getProviders: sinon.SinonStub;
  let fetchJson: sinon.SinonStub;
  let store: ProviderHealthStore;
  let flyoverCheck: FlyoverHealthCheck;

  function answer(byHost: Record<string, unknown>): void {
    fetchJson.callsFake(async (req: BoundedJsonRequest) => {
      const result = byHost[new URL(req.url).host];
      if (result instanceof Error) {
        throw result;
      }
      return result;
    });
  }

  function failureOf(promise: Promise<void>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (e: unknown) => e,
    );
  }

  beforeEach(() => {
    getProviders = sinon.stub().resolves([LP_1, LP_2]);
    fetchJson = sinon.stub();
    answer({'lps.example.com': OK, 'lps.other.example': OK});
    store = new ProviderHealthStore();
    flyoverCheck = new FlyoverHealthCheck({getProviders}, store, fetchJson);
    sinon.stub(flyoverCheck.logger, 'warn');
    sinon.stub(flyoverCheck.logger, 'info');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('reports under the flyover key', () => {
    expect(flyoverCheck.provider).to.equal('flyover');
  });

  it("passes when every LP is healthy, calling each LP's /health once with no retries on the LP pool, public hosts only", async () => {
    await flyoverCheck.check();

    const requests = fetchJson.getCalls().map(call => call.args[0] as BoundedJsonRequest);
    expect(requests.map(req => [req.url, req.maxRetries]).sort()).to.deepEqual([
      ['https://lps.example.com/health', 0],
      ['https://lps.other.example/health', 0],
    ]);
    expect(requests.every(req => req.permits === flyoverLpPermits)).to.be.true();
    expect(requests.every(req => req.publicOnly === true)).to.be.true();
    expect(
      store.getLiquidityProviders('flyover').map(lp => [lp.id, lp.name, lp.status]),
    ).to.deepEqual([
      [1, 'Default Provider', 'up'],
      [2, 'Teks', 'up'],
    ]);
  });

  it('passes while at least one LP is healthy, storing a degraded one as down', async () => {
    answer({'lps.example.com': OK, 'lps.other.example': DEGRADED});

    await flyoverCheck.check();

    const [lp1, lp2] = store.getLiquidityProviders('flyover');
    expect(lp1.status).to.equal('up');
    expect(lp2).to.containDeep({status: 'down', reason: 'error'});
  });

  it('fails with the reason every LP shares, or error when they differ', async () => {
    answer({
      'lps.example.com': new ProviderHttpStatusError(502),
      'lps.other.example': new ProviderHttpStatusError(503),
    });
    expect(await failureOf(flyoverCheck.check())).to.containDeep({reason: 'http_5xx'});

    answer({
      'lps.example.com': new ProviderHttpStatusError(502),
      'lps.other.example': new ProviderTimeoutError(LIQUIDITY_PROVIDER_CHECK_TIMEOUT_MS),
    });
    expect(await failureOf(flyoverCheck.check())).to.containDeep({reason: 'error'});
  });

  it('counts an LP whose URL is not https as down without calling it', async () => {
    getProviders.resolves([{...LP_1, apiBaseUrl: 'http://10.0.0.5:8080'}]);

    expect(await failureOf(flyoverCheck.check())).to.containDeep({reason: 'error'});
    sinon.assert.notCalled(fetchJson);
  });

  it('ignores disabled LPs', async () => {
    getProviders.resolves([LP_1, {...LP_2, status: false}]);

    await flyoverCheck.check();

    expect(store.getLiquidityProviders('flyover').map(lp => lp.id)).to.deepEqual([1]);
    sinon.assert.calledOnce(fetchJson);
  });

  it('fails with no_capacity when no LP is enabled', async () => {
    getProviders.resolves([{...LP_1, status: false}]);

    expect(await failureOf(flyoverCheck.check())).to.containDeep({reason: 'no_capacity'});
    expect(store.getLiquidityProviders('flyover')).to.deepEqual([]);
  });

  it('applies the up/down rules to each LP across rounds', async () => {
    await flyoverCheck.check();
    answer({'lps.example.com': OK, 'lps.other.example': DEGRADED});

    for (let round = 1; round < DOWN_AFTER_FAILURES; round++) {
      await flyoverCheck.check();
      expect(store.getLiquidityProviders('flyover')[1].status).to.equal('up');
    }
    await flyoverCheck.check();

    expect(store.getLiquidityProviders('flyover')[1].status).to.equal('down');
  });

  it('stays down while the LPs take turns passing, as each LP does', async () => {
    answer({'lps.example.com': DEGRADED, 'lps.other.example': DEGRADED});
    expect(await failureOf(flyoverCheck.check())).to.be.instanceOf(ProviderCheckFailure);

    for (let round = 0; round < 4; round++) {
      answer(
        round % 2 === 0
          ? {'lps.example.com': OK, 'lps.other.example': DEGRADED}
          : {'lps.example.com': DEGRADED, 'lps.other.example': OK},
      );
      expect(await failureOf(flyoverCheck.check())).to.containDeep({reason: 'error'});
    }
    expect(store.getLiquidityProviders('flyover').map(lp => lp.status)).to.deepEqual([
      'down',
      'down',
    ]);
  });

  it('passes the same round the first LP is up again', async () => {
    answer({'lps.example.com': DEGRADED, 'lps.other.example': DEGRADED});
    await failureOf(flyoverCheck.check());
    answer({'lps.example.com': OK, 'lps.other.example': DEGRADED});

    expect(await failureOf(flyoverCheck.check())).to.be.instanceOf(ProviderCheckFailure);
    expect(await failureOf(flyoverCheck.check())).to.be.undefined();
    expect(store.getLiquidityProviders('flyover')[0].status).to.equal('up');
  });

  it('stores nothing once the job time limit has passed', async () => {
    const timeLimit = new AbortController();
    timeLimit.abort();

    await expect(flyoverCheck.check(timeLimit.signal)).to.be.rejectedWith(
      ProviderCheckFailure,
      {reason: 'timeout'},
    );
    expect(store.getLiquidityProviders('flyover')).to.deepEqual([]);
  });

  it('does not clear the LP list once the job time limit has passed', async () => {
    await flyoverCheck.check();
    getProviders.resolves([{...LP_1, status: false}]);
    const timeLimit = new AbortController();
    timeLimit.abort();

    await expect(flyoverCheck.check(timeLimit.signal)).to.be.rejectedWith(
      ProviderCheckFailure,
      {reason: 'timeout'},
    );
    expect(store.getLiquidityProviders('flyover')).to.have.length(2);
  });

  it('passes the discovery error on when the LP list was never read', async () => {
    const nodeDown = new Error('node down');
    getProviders.rejects(nodeDown);

    expect(await failureOf(flyoverCheck.check())).to.equal(nodeDown);
    sinon.assert.notCalled(fetchJson);
  });

  it('keeps checking the last listed LPs when discovery fails later', async () => {
    await flyoverCheck.check();
    getProviders.rejects(new Error('node down'));
    fetchJson.resetHistory();

    await flyoverCheck.check();

    sinon.assert.calledTwice(fetchJson);
  });

  it('logs once when discovery starts failing and once when it recovers', async () => {
    const warn = flyoverCheck.logger.warn as unknown as sinon.SinonStub;
    const info = flyoverCheck.logger.info as unknown as sinon.SinonStub;
    await flyoverCheck.check();
    getProviders.rejects(new Error('node down'));

    await flyoverCheck.check();
    await flyoverCheck.check();

    sinon.assert.calledOnce(warn);
    expect(warn.firstCall.args[0]).to.containDeep({event: 'flyover_discovery_failed'});
    sinon.assert.notCalled(info);

    getProviders.resolves([LP_1, LP_2]);
    await flyoverCheck.check();
    await flyoverCheck.check();

    sinon.assert.calledOnce(info);
    expect(info.firstCall.args[0]).to.containDeep({event: 'flyover_discovery_recovered'});
  });

  it('stops using the last listed LPs once they are older than the max age', async () => {
    // Only Date is faked: the check's time limits still need real timers.
    const clock = sinon.useFakeTimers({now: Date.now(), toFake: ['Date']});
    await flyoverCheck.check();
    const nodeDown = new Error('node down');
    getProviders.rejects(nodeDown);

    clock.tick(FLYOVER_DISCOVERY_MAX_AGE_MS - 1);
    await flyoverCheck.check();
    fetchJson.resetHistory();
    clock.tick(1);

    expect(await failureOf(flyoverCheck.check())).to.equal(nodeDown);
    sinon.assert.notCalled(fetchJson);
  });

  it('fails with error when no discovery address is configured', async () => {
    const unconfigured = new FlyoverHealthCheck(undefined, store, fetchJson);

    await expect(unconfigured.check()).to.be.rejectedWith(ProviderCheckFailure, {
      reason: 'error',
    });
  });

  it('takes the discovery address from FLYOVER_DISCOVERY_ADDRESS, then from NETWORK', () => {
    expect(
      flyoverDiscoveryAddress({FLYOVER_DISCOVERY_ADDRESS: '0xabc', NETWORK: 'mainnet'}),
    ).to.equal('0xabc');
    expect(flyoverDiscoveryAddress({FLYOVER_DISCOVERY_ADDRESS: '', NETWORK: 'mainnet'})).to.equal(
      FLYOVER_DISCOVERY_ADDRESSES.mainnet,
    );
    expect(flyoverDiscoveryAddress({})).to.equal(FLYOVER_DISCOVERY_ADDRESSES.testnet);
    expect(flyoverDiscoveryAddress({NETWORK: 'regtest'})).to.be.undefined();
  });
});
