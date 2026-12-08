import * as Sentry from '@sentry/node';
import { redactSubscriberData } from './lib/sentryRedaction.ts';

// Sentry must be initialized before any other module is imported, so this file
// is preloaded via `node --import ./src/instrument.ts` (see package.json scripts).
// An empty/undefined SENTRY_DSN makes init a no-op, so this is safe in every env.
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT,
  release: process.env.SENTRY_RELEASE ?? '',
  beforeSend: redactSubscriberData,
});
