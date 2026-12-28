import { GateKind, Station } from '../tickets/tickets.types';
import { StatsRange } from '../../helpers/constants';
import { StatsModel } from './stats.model';
import * as Types from './stats.types';

// NOTE: the stations an agent works at, each with the gate a person decides after it
const STATIONS: { station: Station; gate?: GateKind }[] = [
  { station: 'plan', gate: 'plan_approval' },
  { station: 'build' },
  { station: 'review', gate: 'code_review' },
];

export class StatsService {
  constructor(private readonly statsModel: StatsModel) {}

  async getStats(now: number = Date.now()): Promise<Types.Stats> {
    const today: number = Math.floor(now / StatsRange.DAY_MS);
    const first: number = today - StatsRange.DAYS + 1;
    const from: number = first * StatsRange.DAY_MS;

    const [days, shipped, agents, people]: [
      Types.DayRow[],
      number,
      Types.TimeRow[],
      Types.TimeRow[],
    ] = await Promise.all([
      this.statsModel.listDaySpend(from),
      this.statsModel.countShipped(from),
      this.statsModel.listAgentTimes(from),
      this.statsModel.listPersonTimes(from),
    ]);

    const spend: Types.DaySpend[] = this.toSpend(days, first);

    const stations: Types.StationTime[] = STATIONS.map(({ station, gate }) => ({
      station,
      agent_ms: this.toAverage(agents, shipped, station),
      person_ms: this.toAverage(people, shipped, gate),
    }));

    const stats: Types.Stats = { spend, shipped, stations };

    return stats;
  }

  // NOTE: every day of the range, the ones nothing finished on at 0
  private toSpend(rows: Types.DayRow[], first: number): Types.DaySpend[] {
    const costs: Map<number, number> = new Map(rows.map((row) => [row.day, row.cost_usd]));

    const spend: Types.DaySpend[] = Array.from({ length: StatsRange.DAYS }, (_, index) => {
      const day: number = first + index;
      const date: Date = new Date(day * StatsRange.DAY_MS);
      const name: string = date.toISOString().slice(0, StatsRange.DAY_NAME_LENGTH);

      return { day: name, cost_usd: costs.get(day) ?? 0 };
    });

    return spend;
  }

  private toAverage(rows: Types.TimeRow[], shipped: number, name?: string): number {
    const row: Types.TimeRow | undefined = rows.find((each) => each.name === name);
    const average: number = row && shipped ? Math.round(row.total_ms / shipped) : 0;

    return average;
  }
}
