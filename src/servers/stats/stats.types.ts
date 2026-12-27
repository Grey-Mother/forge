import { Station } from '../tickets/tickets.types';

// NOTE: what the runs that finished on one UTC day cost
export interface DaySpend {
  day: string;
  cost_usd: number;
}

// NOTE: a shipped ticket's average time at a station: agents at work, then a person's decision
export interface StationTime {
  station: Station;
  agent_ms: number;
  person_ms: number;
}

export interface Stats {
  spend: DaySpend[];
  // NOTE: the tickets the averages in `stations` are over
  shipped: number;
  stations: StationTime[];
}

export interface DayRow {
  day: number;
  cost_usd: number;
}

export interface TimeRow {
  // NOTE: a run's station or a gate's kind
  name: string;
  total_ms: number;
}
