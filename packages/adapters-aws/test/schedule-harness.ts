import {
  GetScheduleCommand,
  ListSchedulesCommand,
  type SchedulerClient,
} from '@aws-sdk/client-scheduler';
import type { ScheduleEntry } from '@spur/ports/contract';
import { scheduleDescriptionSchema } from '../src/index.ts';

/**
 * The schedules of a group as port entries, for the ScheduleStore contract harness (moto under
 * test:int, AWS under test:aws). The store keeps the port id and cron in each description.
 */
export async function listSchedules(
  client: SchedulerClient,
  groupName: string,
): Promise<ScheduleEntry[]> {
  const entries: ScheduleEntry[] = [];
  let NextToken: string | undefined;
  do {
    const out = await client.send(new ListSchedulesCommand({ GroupName: groupName, NextToken }));
    for (const { Name } of out.Schedules ?? []) {
      const got = await client.send(new GetScheduleCommand({ Name, GroupName: groupName }));
      const { id, cron } = scheduleDescriptionSchema.parse(JSON.parse(got.Description ?? ''));
      entries.push({
        id,
        cron,
        timezone: got.ScheduleExpressionTimezone ?? '',
        target: JSON.parse(got.Target?.Input ?? 'null'),
      });
    }
    NextToken = out.NextToken;
  } while (NextToken !== undefined);
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}
