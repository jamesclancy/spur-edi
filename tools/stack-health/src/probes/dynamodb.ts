import { z } from 'zod';
import type { Clock } from '../clock.ts';
import type { StackConfig } from '../config.ts';
import type { Probe } from '../runner.ts';
import { awsJson } from './aws-json.ts';

const listTablesSchema = z.object({ TableNames: z.array(z.string()) });

/** DynamoDB Local answers a signed `ListTables`. Tables themselves belong to WP-010. */
export function dynamodbProbe(config: StackConfig, now: Clock): Probe {
  const endpoint = `http://${config.host}:${config.ports.dynamodb}`;
  return {
    name: 'dynamodb-local',
    async check(signal) {
      const json = await awsJson({
        endpoint,
        service: 'dynamodb',
        target: 'DynamoDB_20120810.ListTables',
        body: {},
        aws: config.aws,
        signal,
        now,
      });
      listTablesSchema.parse(json);
    },
  };
}
