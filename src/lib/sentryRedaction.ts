import type { ErrorEvent } from '@sentry/node';

const SUBSCRIBER_FIELDS = ['email', 'sms', 'query', 'search_description', 'elastic_query'];

export const redactSubscriberData = (event: ErrorEvent): ErrorEvent => {
  if (typeof event.request?.data !== 'string') {
    return event;
  }

  let data: unknown;
  try {
    data = JSON.parse(event.request.data);
  } catch {
    delete event.request.data;
    return event;
  }

  if (typeof data === 'object' && data !== null) {
    for (const field of SUBSCRIBER_FIELDS) {
      delete (data as Record<string, unknown>)[field];
    }
    event.request.data = JSON.stringify(data);
  }

  return event;
};
