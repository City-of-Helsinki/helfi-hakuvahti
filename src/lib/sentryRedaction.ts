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

  if (typeof data !== 'object' || data === null || !SUBSCRIBER_FIELDS.some((field) => field in data)) {
    return event;
  }

  const redacted = Object.fromEntries(Object.entries(data).filter(([key]) => !SUBSCRIBER_FIELDS.includes(key)));
  event.request.data = JSON.stringify(redacted);

  return event;
};
