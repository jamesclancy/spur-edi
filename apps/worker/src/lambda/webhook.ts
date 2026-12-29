// Entry point of the `job-webhook` Lambda (WP-813): signed event webhook deliveries.
import { sqsHandler } from '../sqs.ts';
import { stdoutLog } from '../stdout.ts';
import { worker } from './container.ts';

export const handler = sqsHandler('webhook', worker.webhook, stdoutLog);
