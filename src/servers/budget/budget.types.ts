// NOTE: the UTC month's spend against the limits; a limit that is not set is left out, with what it derives
export interface Budget {
  month: string;
  spent_usd: number;
  allowed: boolean;
  monthly_usd?: number;
  remaining_usd?: number;
  ticket_cap_usd?: number;
}

export type MonthlyLimit = Pick<Budget, 'monthly_usd' | 'remaining_usd'>;

// NOTE: a UTC calendar month: its name (YYYY-MM) and its half-open range [start, end) in epoch ms
export interface Month {
  name: string;
  start: number;
  end: number;
}

export interface Spend {
  spent_usd: number;
}
