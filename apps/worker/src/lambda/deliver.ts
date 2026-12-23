// Entry point of the `job-deliver` Lambda; WP-602 wires it in CDK.
import { sqsHandler } from '../sqs.ts';
import { stdoutLog } from '../stdout.ts';
import { worker } from './container.ts';

export const handler = sqsHandler('deliver', worker.deliver, stdoutLog);
