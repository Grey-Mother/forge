import { BudgetService } from '../../src/servers/budget/budget.service';
import { BudgetModel } from '../../src/servers/budget/budget.model';
import { Budget } from '../../src/servers/budget/budget.types';
import { Mock, vi } from 'vitest';

// NOTE: a plain object, so each test sets the limits it needs; env.ts hard-exits without a .env
const env: Record<string, number | undefined> = vi.hoisted(() => ({}));

vi.mock('../../src/helpers/env', () => ({ env }));

describe('BudgetService', function () {
  const REQUESTED_TIMEOUT: number = 900_000;
  const DECEMBER: number = Date.UTC(2026, 11, 1);
  const JANUARY: number = Date.UTC(2027, 0, 1);
  const FEBRUARY: number = Date.UTC(2027, 1, 1);
  const DAY: number = 86_400_000;
  // NOTE: the spend the model answers by default, the limits the tests set, and December's name
  const SPENT: number = 12.5;
  const MONTHLY: number = 500;
  const TICKET_CAP: number = 25.5;
  const DECEMBER_NAME: string = '2026-12';
  // NOTE: when the process of most tests started: the day before the month
  const EVE: number = DECEMBER - DAY;
  const model: { sumSpend: Mock } = { sumSpend: vi.fn() };
  let service: BudgetService;

  // NOTE: a service whose process started at `at`
  function startAt(at: number): BudgetService {
    vi.setSystemTime(at);

    const started: BudgetService = new BudgetService(model as unknown as BudgetModel);

    return started;
  }

  beforeEach(function () {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.resetAllMocks();

    env.RUN_REQUESTED_TIMEOUT = REQUESTED_TIMEOUT;
    env.BUDGET_MONTHLY_USD = undefined;
    env.BUDGET_TICKET_CAP_USD = undefined;
    model.sumSpend.mockResolvedValue(SPENT);
    service = startAt(EVE);
  });

  afterEach(function () {
    vi.useRealTimers();
  });

  describe('When reading the budget', function () {
    it('should answer allowed true and the spend, with no limits, when none is set', async function () {
      const now: number = Date.UTC(2026, 11, 20, 12);
      const budget: Budget = await service.getBudget(now);

      expect(budget).toStrictEqual({ month: DECEMBER_NAME, spent_usd: SPENT, allowed: true });
      expect(model.sumSpend).toHaveBeenCalledExactlyOnceWith(DECEMBER, JANUARY);
    });

    it.each([
      { name: 'its first millisecond', now: JANUARY, month: '2027-01', range: [JANUARY, FEBRUARY] },
      {
        name: 'the last millisecond before it',
        now: JANUARY - 1,
        month: DECEMBER_NAME,
        range: [DECEMBER, JANUARY],
      },
    ])(
      'should sum the UTC month at $name, from its start up to the next one',
      async function ({ now, month, range }) {
        const budget: Budget = await service.getBudget(now);

        expect(budget).toStrictEqual({ month, spent_usd: SPENT, allowed: true });
        expect(model.sumSpend).toHaveBeenCalledExactlyOnceWith(...range);
      },
    );

    it('should read the month of now when no time is given', async function () {
      const lastMinute: number = Date.UTC(2026, 11, 31, 23, 59);

      vi.setSystemTime(lastMinute);

      const budget: Budget = await service.getBudget();

      expect(budget.month).toBe(DECEMBER_NAME);
      expect(model.sumSpend).toHaveBeenCalledExactlyOnceWith(DECEMBER, JANUARY);
    });

    it.each([
      {
        name: 'a spend under the limit',
        monthly: 10,
        spent: 9.7,
        expected: { allowed: true, remaining_usd: 0.3 },
      },
      {
        name: 'a spend equal to the limit',
        monthly: 10,
        spent: 10,
        expected: { allowed: false, remaining_usd: 0 },
      },
      {
        name: 'a spend past the limit',
        monthly: 10,
        spent: SPENT,
        expected: { allowed: false, remaining_usd: 0 },
      },
      {
        name: 'a limit of 0',
        monthly: 0,
        spent: 0,
        expected: { allowed: false, remaining_usd: 0 },
      },
    ])(
      'should answer $name with allowed and remaining_usd',
      async function ({ monthly, spent, expected }) {
        env.BUDGET_MONTHLY_USD = monthly;
        model.sumSpend.mockResolvedValue(spent);

        const budget: Budget = await service.getBudget(DECEMBER);

        expect(budget).toStrictEqual({
          month: DECEMBER_NAME,
          spent_usd: spent,
          allowed: expected.allowed,
          monthly_usd: monthly,
          remaining_usd: expected.remaining_usd,
        });
      },
    );

    it('should answer the ticket cap when it is set, and leave out the monthly limit that is not', async function () {
      env.BUDGET_TICKET_CAP_USD = TICKET_CAP;

      const budget: Budget = await service.getBudget(DECEMBER);

      expect(budget).toStrictEqual({
        month: DECEMBER_NAME,
        spent_usd: SPENT,
        allowed: true,
        ticket_cap_usd: TICKET_CAP,
      });
    });
  });

  describe('When the sweep asks whether requested runs are held', function () {
    const MIDMONTH: number = Date.UTC(2026, 11, 20);

    it('should hold nothing and read no spend without a monthly limit', async function () {
      const err: Error = new Error('connection lost');

      model.sumSpend.mockRejectedValue(err);
      service = startAt(MIDMONTH);

      const held: boolean = await service.isHeld(MIDMONTH);

      expect(held).toBe(false);
      expect(model.sumSpend).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'used up', spent: MONTHLY, expected: true },
      { name: 'not used up', spent: 499.99, expected: false },
    ])(
      'should answer $expected when the month is $name, past the timeout since the month and the process started',
      async function ({ spent, expected }) {
        env.BUDGET_MONTHLY_USD = MONTHLY;
        model.sumSpend.mockResolvedValue(spent);

        const held: boolean = await service.isHeld(MIDMONTH);

        expect(held).toBe(expected);
        expect(model.sumSpend).toHaveBeenCalledExactlyOnceWith(DECEMBER, JANUARY);
      },
    );

    it.each([
      {
        name: 'the month started',
        started: EVE,
        now: JANUARY + REQUESTED_TIMEOUT - 1,
        resumes: JANUARY + REQUESTED_TIMEOUT,
      },
      {
        name: 'the process started',
        started: MIDMONTH,
        now: MIDMONTH + REQUESTED_TIMEOUT - 1,
        resumes: MIDMONTH + REQUESTED_TIMEOUT,
      },
    ])(
      'should hold them, without reading the spend, until the requested timeout has passed since $name',
      async function ({ started, now, resumes }) {
        env.BUDGET_MONTHLY_USD = MONTHLY;
        service = startAt(started);

        const before: boolean = await service.isHeld(now);
        const read: number = model.sumSpend.mock.calls.length;
        const after: boolean = await service.isHeld(resumes);

        expect({ before, read, after }).toStrictEqual({ before: true, read: 0, after: false });
      },
    );

    it('should throw when the spend cannot be read', async function () {
      const err: Error = new Error('connection lost');

      env.BUDGET_MONTHLY_USD = MONTHLY;
      model.sumSpend.mockRejectedValue(err);

      await expect(service.isHeld(MIDMONTH)).rejects.toBe(err);
    });
  });
});
