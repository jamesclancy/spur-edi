import { webhookJobSchema } from '@spur/domain';
import type { LogSink } from '@spur/engine';
import type { JobHandler } from '@spur/ports';

/**
 * The `webhook` queue's handler until WP-813 delivers (CR-092). It fails every valid job, so the
 * queue keeps it and nothing is lost, and logs only ids and counts (REQ-CON-008). A message that
 * is not a webhook job is logged and acknowledged, as the engine does with an invalid job.
 */
// WP-813 replaces this with signing, delivery, retries and the delivery log.
export function createWebhookStub(log: LogSink): JobHandler {
  return async (batch) => {
    const failed: string[] = [];
    for (const { messageId, receiveCount, job } of batch) {
      const parsed = webhookJobSchema.safeParse(job);
      if (!parsed.success) {
        // Issue codes and schema paths only: values come from the message.
        const issues = parsed.error.issues.map((i) => ({ code: i.code, path: i.path.join('.') }));
        log.error('job.invalid', { queue: 'webhook', messageId, issues });
        continue;
      }
      const { tenantId, subscriptionId, events } = parsed.data;
      log.warn('webhook.delivery_unavailable', {
        queue: 'webhook',
        messageId,
        receiveCount,
        tenantId,
        subscriptionId,
        events: events.length,
      });
      failed.push(messageId);
    }
    return failed;
  };
}
