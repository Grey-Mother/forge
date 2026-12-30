import { Weekdays } from '../../helpers/constants';

export type Weekday = (typeof Weekdays)[number];

export const REPORT_STATUSES = ['retry', 'posting', 'posted', 'empty', 'failed'] as const;

export type ReportStatus = (typeof REPORT_STATUSES)[number];
