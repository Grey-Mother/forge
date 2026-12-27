import { StatsService } from '../../src/servers/stats/stats.service';
import { StatsModel } from '../../src/servers/stats/stats.model';
import { Stats } from '../../src/servers/stats/stats.types';
import { vi } from 'vitest';

describe('StatsService', function () {
  const DAY: number = 86_400_000;
  // NOTE: noon, so the range starts at a midnight of its own
  const NOW: number = Date.UTC(2026, 11, 27, 12);
  const TODAY: number = Date.UTC(2026, 11, 27) / DAY;
  const FIRST: number = TODAY - 13;
  const model = {
    listDaySpend: vi.fn(),
    countShipped: vi.fn(),
    listAgentTimes: vi.fn(),
    listPersonTimes: vi.fn(),
  };
  const service: StatsService = new StatsService(model as unknown as StatsModel);

  beforeEach(function () {
    model.listDaySpend.mockResolvedValue([]);
    model.countShipped.mockResolvedValue(0);
    model.listAgentTimes.mockResolvedValue([]);
    model.listPersonTimes.mockResolvedValue([]);
  });

  it('should list 14 UTC days up to today, a day with no runs at 0', async function () {
    model.listDaySpend.mockResolvedValue([
      { day: TODAY, cost_usd: 4.1 },
      { day: FIRST, cost_usd: 1.6 },
    ]);

    const { spend }: Stats = await service.getStats(NOW);

    expect(model.listDaySpend).toHaveBeenCalledWith(FIRST * DAY);
    expect(spend).toHaveLength(14);
    expect(spend[0]).toEqual({ day: '2026-12-14', cost_usd: 1.6 });
    expect(spend[1]).toEqual({ day: '2026-12-15', cost_usd: 0 });
    expect(spend[13]).toEqual({ day: '2026-12-27', cost_usd: 4.1 });
  });

  it('should average the times over the tickets that shipped, each gate at its station', async function () {
    model.countShipped.mockResolvedValue(2);
    model.listAgentTimes.mockResolvedValue([
      { name: 'plan', total_ms: 100 },
      { name: 'build', total_ms: 400 },
    ]);
    model.listPersonTimes.mockResolvedValue([
      { name: 'code_review', total_ms: 1000 },
      { name: 'budget', total_ms: 9000 },
    ]);

    const { shipped, stations }: Stats = await service.getStats(NOW);

    expect(shipped).toBe(2);
    expect(stations).toEqual([
      { station: 'plan', agent_ms: 50, person_ms: 0 },
      { station: 'build', agent_ms: 200, person_ms: 0 },
      { station: 'review', agent_ms: 0, person_ms: 500 },
    ]);
  });

  it('should answer zeros while nothing shipped', async function () {
    const { stations }: Stats = await service.getStats(NOW);

    expect(stations.map((each) => each.agent_ms + each.person_ms)).toEqual([0, 0, 0]);
  });
});
