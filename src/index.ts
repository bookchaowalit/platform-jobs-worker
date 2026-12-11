import * as Sentry from '@sentry/cloudflare';
import { sentryOptions } from './sentry.js';
import {
  handleQueue, handleRequest, handleScheduled, type Env, type JobEnvelope, type MessageBatchLike,
} from './worker.js';

export { JobsDlqState } from './dlq-object.js';

interface ScheduledControllerLike {
  readonly scheduledTime: number;
}

// Uncaught errors reach Sentry when SENTRY_DSN is set (errors only; see src/sentry.ts).
export default Sentry.withSentry((env: Env) => sentryOptions(env), {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  async scheduled(controller: ScheduledControllerLike, env: Env): Promise<void> {
    await handleScheduled(controller.scheduledTime, env);
  },
  queue(batch: MessageBatchLike<JobEnvelope>, env: Env): Promise<void> {
    return handleQueue(batch, env);
  },
});
