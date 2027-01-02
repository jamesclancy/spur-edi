import { Aws, type Stack } from 'aws-cdk-lib';
import { ServicePrincipal } from 'aws-cdk-lib/aws-iam';

/** The schedule group EventBridge Scheduler puts a schedule in when none is named. */
export const DEFAULT_SCHEDULE_GROUP = 'default';

/**
 * EventBridge Scheduler, as the principal of an execution role, for the schedules of one group of
 * this account only. Scheduler sends the ARN of the schedule's group as `aws:SourceArn`, never the
 * schedule's own: a condition on a schedule or a name prefix refuses every invocation (WP-855).
 * https://docs.aws.amazon.com/scheduler/latest/UserGuide/cross-service-confused-deputy-prevention.html
 */
export function schedulerPrincipal(stack: Stack, groupName: string): ServicePrincipal {
  return new ServicePrincipal('scheduler.amazonaws.com', {
    conditions: {
      StringEquals: {
        'aws:SourceAccount': stack.account,
        'aws:SourceArn': `arn:${Aws.PARTITION}:scheduler:${stack.region}:${stack.account}:schedule-group/${groupName}`,
      },
    },
  });
}
