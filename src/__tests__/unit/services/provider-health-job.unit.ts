import {expect, sinon} from '@loopback/testlab';
import {
  ProviderCheckFailure,
  ProviderHealthCheck,
  ProviderHealthJob,
  ProviderHealthStore,
} from '../../../services/provider-health';

/** A provider check whose next answer the test decides. */
class FakeCheck implements ProviderHealthCheck {
  calls = 0;
  appliesOwnRules = false;
  signal?: AbortSignal;
  answer: () => Promise<void> = () => Promise.resolve();

  constructor(readonly provider: string) {}

  check(signal?: AbortSignal): Promise<void> {
    this.calls += 1;
    this.signal = signal;
    return this.answer();
  }
}

const refused = () =>
  Promise.reject(
    Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'}),
  );
const never = () => new Promise<void>(() => {});

/** A job with its logger silenced, so test output shows only results. */
function makeJob(
  checks: ProviderHealthCheck[],
  store: ProviderHealthStore,
  intervalMs = 30_000,
): ProviderHealthJob {
  const job = new ProviderHealthJob(checks, store, intervalMs, 50);
  sinon.stub(job.logger, 'info');
  sinon.stub(job.logger, 'warn');
  sinon.stub(job.logger, 'error');
  return job;
}

describe('Provider health: background job', () => {
  let store: ProviderHealthStore;
  let powpeg: FakeCheck;
  let job: ProviderHealthJob;

  beforeEach(() => {
    store = new ProviderHealthStore();
    powpeg = new FakeCheck('powpeg');
    job = makeJob([powpeg], store);
  });

  afterEach(() => {
    job.stop();
    sinon.restore();
  });

  describe('one round', () => {
    it('stores a passing provider as up', async () => {
      await job.runRound();

      expect(store.get('powpeg')).to.containDeep({status: 'up', reason: null});
    });

    it('stores a failing provider as down, with the reason code', async () => {
      powpeg.answer = refused;

      await job.runRound();

      expect(store.get('powpeg')).to.containDeep({status: 'down', reason: 'refused'});
    });

    it('keeps the reason a check gives itself', async () => {
      powpeg.answer = () =>
        Promise.reject(new ProviderCheckFailure('no_capacity', 'full'));

      await job.runRound();

      expect(store.get('powpeg')!.reason).to.equal('no_capacity');
    });

    it('counts a check over the time limit as a timeout', async () => {
      powpeg.answer = never;

      await job.runRound();

      const result = store.get('powpeg')!;
      expect(result).to.containDeep({status: 'down', reason: 'timeout'});
      expect(result.durationMs).to.be.greaterThanOrEqual(45);
    });

    it('aborts the signal of a check over the time limit, and only of that one', async () => {
      await job.runRound();
      expect(powpeg.signal!.aborted).to.be.false();

      powpeg.answer = never;
      await job.runRound();
      expect(powpeg.signal!.aborted).to.be.true();
    });

    it('stores a check that throws instead of rejecting as down', async () => {
      powpeg.answer = () => {
        throw new Error('boom');
      };

      await job.runRound();

      expect(store.get('powpeg')).to.containDeep({status: 'down', reason: 'error'});
    });

    it('records when the check ended and how long it took', async () => {
      const before = Date.now();

      await job.runRound();

      const result = store.get('powpeg')!;
      expect(result.checkedAt.getTime()).to.be.within(before, Date.now());
      expect(result.durationMs).to.be.within(0, Date.now() - before);
    });

    it('checks every provider, and one failure does not touch the others', async () => {
      const other = new FakeCheck('flyover-lp-1');
      other.answer = refused;
      job = makeJob([powpeg, other], store);

      await job.runRound();

      expect(store.get('powpeg')!.status).to.equal('up');
      expect(store.get('flyover-lp-1')!.status).to.equal('down');
    });

    it('does not start a second round while one is running', async () => {
      powpeg.answer = never;

      await Promise.all([job.runRound(), job.runRound()]);

      expect(powpeg.calls).to.equal(1);
    });
  });

  describe('status over several rounds', () => {
    it('goes down on the third failure in a row and up on the second pass', async () => {
      const statuses: string[] = [];
      const answers = [undefined, refused, refused, refused, undefined, undefined];
      for (const answer of answers) {
        powpeg.answer = answer ?? (() => Promise.resolve());
        // eslint-disable-next-line no-await-in-loop
        await job.runRound();
        statuses.push(store.get('powpeg')!.status);
      }

      expect(statuses).to.deepEqual(['up', 'up', 'up', 'down', 'down', 'up']);
    });

    it('stores the result of a check that applies the rules itself as is', async () => {
      powpeg.appliesOwnRules = true;
      const statuses: string[] = [];
      for (const answer of [undefined, refused, refused, undefined]) {
        powpeg.answer = answer ?? (() => Promise.resolve());
        // eslint-disable-next-line no-await-in-loop
        await job.runRound();
        statuses.push(store.get('powpeg')!.status);
      }

      expect(statuses).to.deepEqual(['up', 'down', 'down', 'up']);
      expect(store.get('powpeg')!.since).to.eql(store.get('powpeg')!.checkedAt);
    });

    it('still applies the rules when the time limit cuts such a check short', async () => {
      powpeg.appliesOwnRules = true;
      await job.runRound();
      powpeg.answer = never;

      const statuses: string[] = [];
      for (let round = 0; round < 3; round++) {
        // eslint-disable-next-line no-await-in-loop
        await job.runRound();
        statuses.push(store.get('powpeg')!.status);
      }

      expect(statuses).to.deepEqual(['up', 'up', 'down']);
      expect(store.get('powpeg')!.reason).to.equal('timeout');
    });

    it('logs a change once, not every check', async () => {
      const warn = job.logger.warn as unknown as sinon.SinonStub;
      const info = job.logger.info as unknown as sinon.SinonStub;
      powpeg.answer = refused;

      await job.runRound();
      await job.runRound();
      powpeg.answer = () => Promise.resolve();
      await job.runRound();
      await job.runRound();
      await job.runRound();

      expect(warn.callCount).to.equal(1);
      expect(warn.firstCall.args[0]).to.containDeep({
        event: 'provider_down',
        provider: 'powpeg',
        reason: 'refused',
      });
      expect(info.callCount).to.equal(1);
      expect(info.firstCall.args[0]).to.containDeep({
        event: 'provider_up',
        provider: 'powpeg',
      });
    });
  });

  describe('timer', () => {
    let clock: sinon.SinonFakeTimers;

    beforeEach(() => {
      clock = sinon.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
    });

    afterEach(() => {
      clock.restore();
    });

    it('runs a round at once, then one every interval', async () => {
      job.start();
      await clock.tickAsync(0);
      expect(powpeg.calls).to.equal(1);

      await clock.tickAsync(30_000);
      expect(powpeg.calls).to.equal(2);

      await clock.tickAsync(30_000);
      expect(powpeg.calls).to.equal(3);
    });

    it('runs nothing after it stops', async () => {
      job.start();
      await clock.tickAsync(0);
      job.stop();

      await clock.tickAsync(90_000);

      expect(powpeg.calls).to.equal(1);
    });

    it('starts only once', async () => {
      job.start();
      job.start();

      await clock.tickAsync(30_000);

      expect(powpeg.calls).to.equal(2);
    });

    it('runs nothing when the interval is 0', async () => {
      job = makeJob([powpeg], store, 0);

      job.start();
      await clock.tickAsync(90_000);

      expect(powpeg.calls).to.equal(0);
      expect(store.list()).to.deepEqual([]);
    });
  });
});
