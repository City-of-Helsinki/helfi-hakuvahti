import { Buffer } from 'node:buffer';
import type { FastifyMongoNestedObject, FastifyMongoObject, ObjectId } from '@fastify/mongodb';
import * as Sentry from '@sentry/node';
import { MongoError, type WithId } from 'mongodb';
import type { ElasticProxyJsonResponseType } from '../types/elasticproxy.ts';
import type { QueueInsertDocument } from '../types/queue.ts';
import type { SiteConfigurationType } from '../types/siteConfig.ts';
import { type SubscriptionCollectionType, SubscriptionStatus } from '../types/subscription.ts';
import { ATV } from './atv.ts';
import { ElasticProxyError, elasticProxyCaptureContext } from './elasticProxyError.ts';
import { expiryEmail, newHitsEmail, newHitsSms, renewalSms } from './email.ts';
import { SiteConfigurationLoader } from './siteConfigurationLoader.ts';

export const MAX_CONSECUTIVE_PROXY_FAILURES = 5;

export interface SubscriptionProcessorDeps {
  mongo: FastifyMongoObject & FastifyMongoNestedObject;
  atv: ATV;
  queryElasticProxy(elasticProxyBaseUrl: string, elasticQueryJson: string): Promise<ElasticProxyJsonResponseType>;
}

// Statistics tracking
export interface ProcessingStats {
  sitesProcessed: number;
  subscriptionsChecked: number;
  expiryEmailsQueued: number;
  newResultsEmailsQueued: number;
  smsQueued: number;
  elasticProxyFailures: number;
  elasticQueriesRejected: number;
  elasticQueriesSkipped: number;
}

export const isEmailActive = (sub: Partial<SubscriptionCollectionType>): boolean =>
  sub.email_confirmed !== undefined ? sub.email_confirmed === true : sub.status === SubscriptionStatus.ACTIVE; // legacy fallback

export const isSmsActive = (sub: Partial<SubscriptionCollectionType>): boolean => sub.sms_confirmed === true;

const checkShouldSendExpiryNotification = (
  subscription: Partial<SubscriptionCollectionType>,
  siteConfig: SiteConfigurationType,
): boolean => {
  if (!subscription.created) {
    return false;
  }

  if (subscription.expiry_notification_sent === 1) {
    return false;
  }

  const daysBeforeExpiry = siteConfig.subscription.expiryNotificationDays;
  const subscriptionValidForDays = siteConfig.subscription.maxAge;
  const subscriptionExpiresAt =
    new Date(subscription.created).getTime() + subscriptionValidForDays * 24 * 60 * 60 * 1000;
  const subscriptionExpiryNotificationSentAt = new Date(subscriptionExpiresAt - daysBeforeExpiry * 24 * 60 * 60 * 1000);

  return Date.now() >= subscriptionExpiryNotificationSentAt.getTime();
};

/**
 * Calculates the expected delete_after date based on subscription created date and site config maxAge.
 */
export const calculateExpectedDeleteAfter = (createdDate: Date, maxAge: number): Date => {
  const deleteAfter = new Date(createdDate);
  deleteAfter.setDate(deleteAfter.getDate() + maxAge);
  return deleteAfter;
};

/**
 * Checks if the subscription's delete_after needs to be synced with ATV.
 */
export const needsDeleteAfterSync = (storedDeleteAfter: Date | undefined, expectedDeleteAfter: Date): boolean => {
  if (!storedDeleteAfter) {
    return true;
  }

  const storedDate = new Date(storedDeleteAfter);
  return storedDate.toISOString().substring(0, 10) !== expectedDeleteAfter.toISOString().substring(0, 10);
};

export class SubscriptionProcessor {
  private readonly mongo: SubscriptionProcessorDeps['mongo'];
  private readonly atv: SubscriptionProcessorDeps['atv'];
  private readonly queryElasticProxy: SubscriptionProcessorDeps['queryElasticProxy'];

  constructor({ mongo, atv, queryElasticProxy }: SubscriptionProcessorDeps) {
    this.mongo = mongo;
    this.atv = atv;
    this.queryElasticProxy = queryElasticProxy;
  }

  /**
   * Processes subscriptions for a specific site configuration.
   */
  async processSiteSubscriptions(
    siteConfig: SiteConfigurationType,
    stats: ProcessingStats,
    isDryRun: boolean,
  ): Promise<void> {
    const collection = this.mongo.db?.collection('subscription');
    const queueCollection = this.mongo.db?.collection('queue');

    if (!collection || !queueCollection) {
      throw new Error('MongoDB collections not available');
    }

    Sentry.addBreadcrumb({
      category: 'site',
      message: `Processing subscriptions for site ${siteConfig.id}`,
      level: 'info',
      data: {
        site_id: siteConfig.id,
        site_name: siteConfig.name,
      },
    });

    // List of all enabled subscriptions for this site
    // @fixme This query needs to have a limit so the memory
    //   usage doesn't grow without bounds.
    const result = await collection
      .find({
        status: SubscriptionStatus.ACTIVE,
        site_id: siteConfig.id,
      })
      .toArray();

    stats.subscriptionsChecked += result.length;

    let consecutiveProxyFailures = 0;
    let proxyFailureReported = false;

    // Process subscriptions sequentially to avoid overwhelming the system
    await result.reduce(async (previousPromise, subscription) => {
      // @todo move this to a for loop, using
      //   reduce() here is quite hard to reason.
      await previousPromise;

      // One failing subscription must not stop the rest of the run.
      try {
        console.info(`Processing subscription ${subscription._id} for site ${siteConfig.id}`);

        // Resolve user data from ATV if stored there
        let resolvedQuery: string = subscription.query;
        let resolvedSearchDescription: string = subscription.search_description ?? '';
        let resolvedElasticQuery: string | undefined = subscription.elastic_query;

        if (subscription.user_data_in_atv) {
          try {
            const atvData = await this.atv.getDocument(ATV.getAtvId(subscription));
            resolvedQuery = atvData.query ?? '';
            resolvedSearchDescription = atvData.search_description ?? '';
            resolvedElasticQuery = atvData.elastic_query;

            console.info(`Subscription details loaded from ATV for ${subscription._id} (site: ${siteConfig.id})`);
          } catch (e) {
            console.error(`Failed to load user data from ATV for ${subscription._id}`, e);
            Sentry.captureException(e);
            return Promise.resolve();
          }
        }

        const localizedBaseUrl = SiteConfigurationLoader.getLocalizedUrl(siteConfig, subscription.lang);

        // Calculate subscription expiry date
        const subscriptionValidForDays = siteConfig.subscription.maxAge;

        // Self-healing: after a site's maxAge changes, or for a legacy subscription
        // without delete_after, brings ATV and Mongo back to created + maxAge.
        const expectedDeleteAfter = calculateExpectedDeleteAfter(
          new Date(subscription.created),
          subscriptionValidForDays,
        );
        if (needsDeleteAfterSync(subscription.delete_after, expectedDeleteAfter)) {
          console.info(
            `Sync ATV delete_after for ${subscription._id} ` +
              `(stored: ${subscription.delete_after?.toISOString().substring(0, 10) ?? 'none'}, ` +
              `expected: ${expectedDeleteAfter.toISOString().substring(0, 10)})`,
          );

          if (!isDryRun) {
            try {
              await this.atv.updateDocumentDeleteAfter(ATV.getAtvId(subscription), expectedDeleteAfter);
              await collection.updateOne({ _id: subscription._id }, { $set: { delete_after: expectedDeleteAfter } });
            } catch (error) {
              console.error(`Failed to sync ATV delete_after for subscription ${subscription._id}:`, error);
              Sentry.captureException(error);
            }
          }
        }
        const subscriptionExpiresAt =
          new Date(subscription.created).getTime() + subscriptionValidForDays * 24 * 60 * 60 * 1000;
        const subscriptionExpiresAtDate = new Date(subscriptionExpiresAt);
        const day = String(subscriptionExpiresAtDate.getDate()).padStart(2, '0');
        const month = String(subscriptionExpiresAtDate.getMonth() + 1).padStart(2, '0'); // Months are 0-based
        const year = subscriptionExpiresAtDate.getFullYear();
        const formattedExpiryDate = `${day}.${month}.${year}`;

        // If subscription should expire soon, send an expiration email
        if (checkShouldSendExpiryNotification(subscription as Partial<SubscriptionCollectionType>, siteConfig)) {
          console.info(`Sending expiry email to ${ATV.getAtvId(subscription)} (site: ${siteConfig.id})`);

          // Marked sent only after the queue writes succeed, so a failed write is retried on the next run.
          // A message that cannot be built is not retried: it would fail the same way every run.
          let expiryQueued = true;

          // Queue expiry email if email is active
          if (isEmailActive(subscription as Partial<SubscriptionCollectionType>)) {
            try {
              const expiryEmailContent = await expiryEmail(
                subscription.lang,
                {
                  search_description: resolvedSearchDescription,
                  removal_date: formattedExpiryDate,
                  remove_link: `${localizedBaseUrl}/hakuvahti/unsubscribe?subscription=${subscription._id}&hash=${subscription.hash}&site_id=${subscription.site_id}`,
                  renewal_link: `${localizedBaseUrl}/hakuvahti/renew?subscription=${subscription._id}&hash=${subscription.hash}&site_id=${subscription.site_id}`,
                  search_link: resolvedQuery,
                },
                siteConfig,
              );

              const expiryEmailToQueue: QueueInsertDocument = {
                type: 'email',
                atv_id: ATV.getAtvId(subscription),
                content: expiryEmailContent,
              };

              if (!isDryRun) {
                await queueCollection.insertOne(expiryEmailToQueue);
              }
              stats.expiryEmailsQueued++;
            } catch (error) {
              if (error instanceof MongoError) {
                expiryQueued = false;
              }
              console.error(`Error queueing expiry email for subscription ${subscription._id}:`, error);
              Sentry.captureException(error);
            }
          }

          // Queue renewal SMS if subscription has SMS and site supports it
          if (isSmsActive(subscription as Partial<SubscriptionCollectionType>) && siteConfig.subscription.enableSms) {
            console.info(`Sending expiry SMS for ${subscription._id} (site: ${siteConfig.id})`);

            try {
              const smsContent = await renewalSms(
                subscription.lang,
                {
                  expiry_date: formattedExpiryDate,
                  search_description: resolvedSearchDescription,
                  id: subscription._id.toString(),
                },
                siteConfig,
              );

              const smsToQueue: QueueInsertDocument = {
                type: 'sms',
                atv_id: ATV.getAtvId(subscription),
                content: smsContent,
              };

              if (!isDryRun) {
                await queueCollection.insertOne(smsToQueue);
              }
              stats.smsQueued++;
            } catch (error) {
              if (error instanceof MongoError) {
                expiryQueued = false;
              }
              console.error(`Error queueing renewal SMS for subscription ${subscription._id}:`, error);
              Sentry.captureException(error);
            }
          }

          // Dry runs never set the flag, so every dry run lists the same expiry notifications.
          if (!isDryRun && expiryQueued) {
            try {
              await collection.updateOne({ _id: subscription._id }, { $set: { expiry_notification_sent: 1 } });
            } catch (error) {
              // The expiry notification is queued again on the next run.
              console.error(`Failed to mark expiry notification sent for subscription ${subscription._id}:`, error);
              Sentry.captureException(error);
            }
          }
        }

        if (!resolvedElasticQuery) {
          console.error(`Subscription ${subscription._id} has no elastic_query`);
          return Promise.resolve();
        }

        if (consecutiveProxyFailures >= MAX_CONSECUTIVE_PROXY_FAILURES) {
          stats.elasticQueriesSkipped++;
          return Promise.resolve();
        }

        const elasticQuery = Buffer.from(resolvedElasticQuery, 'base64').toString('utf-8');

        let newHits: Record<string, unknown>[];
        try {
          newHits = await this.getNewHitsFromElasticsearch(
            subscription as SubscriptionCollectionType & { _id: ObjectId },
            siteConfig,
            elasticQuery,
          );
          consecutiveProxyFailures = 0;
        } catch (error) {
          if (!(error instanceof ElasticProxyError)) {
            throw error;
          }

          const captureContext = {
            ...elasticProxyCaptureContext(error, siteConfig.id),
            extra: { subscription_id: subscription._id.toString() },
          };

          if (!error.isProxyFailure) {
            consecutiveProxyFailures = 0;
            stats.elasticQueriesRejected++;
            console.error(`Query ${elasticQuery} for ${subscription._id} failed:`, error);
            Sentry.captureException(error, captureContext);
            return Promise.resolve();
          }

          stats.elasticProxyFailures++;
          consecutiveProxyFailures++;
          console.error(`Elasticsearch query for ${subscription._id} failed: ${error.message}`);

          if (!proxyFailureReported) {
            proxyFailureReported = true;
            Sentry.captureException(error, captureContext);
          }

          if (consecutiveProxyFailures === MAX_CONSECUTIVE_PROXY_FAILURES) {
            const message =
              `Elasticsearch proxy failed ${consecutiveProxyFailures} times in a row for site ${siteConfig.id}, ` +
              'skipping its remaining searches in this run';
            console.error(message);
            Sentry.captureMessage(message, {
              level: 'error',
              tags: { site_id: siteConfig.id },
              fingerprint: ['elastic-proxy', siteConfig.id, 'breaker'],
            });
          }
          return Promise.resolve();
        }

        // No new hits
        if (newHits.length === 0) {
          console.info(`No hits for ${subscription._id} from ${siteConfig.name}`);
          return Promise.resolve();
        }

        // Limit hits in email (user can see all via search_link)
        const maxHitsInEmail = siteConfig.mail.maxHitsInEmail ?? 10;
        const hitsForEmail = newHits.slice(0, maxHitsInEmail);

        // Format Mongo DateTime to EU format for email.
        const createdDate: string = new Date(subscription.created).toISOString().substring(0, 10);
        const date = new Date(createdDate);
        const pad = (n: number) => n.toString().padStart(2, '0');
        const formattedCreatedDate = `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;

        // last_checked moves forward only after the queue writes succeed: hits older than it are
        // never checked again. If one channel's write fails, both are queued again on the next run.
        // A message that cannot be built is not retried: it would fail the same way every run.
        let newResultsQueued = true;

        // Queue new hits email if email is active
        if (isEmailActive(subscription as Partial<SubscriptionCollectionType>)) {
          try {
            const emailContent = await newHitsEmail(
              subscription.lang,
              {
                created_date: formattedCreatedDate,
                expiry_date: formattedExpiryDate,
                search_description: resolvedSearchDescription,
                search_link: resolvedQuery,
                remove_link: `${localizedBaseUrl}/hakuvahti/unsubscribe?subscription=${subscription._id}&hash=${subscription.hash}&site_id=${subscription.site_id}`,
                hits: hitsForEmail,
              },
              siteConfig,
            );

            const email: QueueInsertDocument = {
              type: 'email',
              atv_id: ATV.getAtvId(subscription),
              content: emailContent,
            };

            console.info(
              `New email for ${ATV.getAtvId(subscription)}: ${newHits.length} new result(s) (site: ${siteConfig.id})`,
            );

            if (!isDryRun) {
              await queueCollection.insertOne(email);
            }
            stats.newResultsEmailsQueued++;
          } catch (error) {
            if (error instanceof MongoError) {
              newResultsQueued = false;
            }
            console.error(`Error queueing new results email for subscription ${subscription._id}:`, error);
            Sentry.captureException(error);
          }
        }

        // Queue SMS if subscription has SMS confirmed and SMS is enabled for site
        if (isSmsActive(subscription as Partial<SubscriptionCollectionType>) && siteConfig.subscription.enableSms) {
          try {
            const smsContent = await newHitsSms(
              subscription.lang,
              {
                search_description: resolvedSearchDescription,
                id: subscription._id.toString(),
                hits: hitsForEmail,
              },
              siteConfig,
            );

            const smsToQueue: QueueInsertDocument = {
              type: 'sms',
              atv_id: ATV.getAtvId(subscription),
              content: smsContent,
            };

            console.log(`New SMS for ${subscription._id}: ${newHits.length} new result(s) (site: ${siteConfig.id})`);

            if (!isDryRun) {
              await queueCollection.insertOne(smsToQueue);
            }
            stats.smsQueued++;
          } catch (error) {
            if (error instanceof MongoError) {
              newResultsQueued = false;
            }
            console.error(`Error queueing new results SMS for subscription ${subscription._id}:`, error);
            Sentry.captureException(error);
          }
        }

        // Update last_checked
        if (!isDryRun && newResultsQueued) {
          try {
            const dateUnixtime: number = Math.floor(Date.now() / 1000);
            await collection.updateOne({ _id: subscription._id }, { $set: { last_checked: dateUnixtime } });
          } catch (error) {
            // The same hits are queued again on the next run.
            console.error(`Failed to update last_checked for subscription ${subscription._id}:`, error);
            Sentry.captureException(error);
          }
        }
      } catch (error) {
        console.error(`Processing subscription ${subscription._id} failed:`, error);
        Sentry.captureException(error);
      }

      return Promise.resolve();
    }, Promise.resolve());
  }

  private async getNewHitsFromElasticsearch(
    subscription: WithId<SubscriptionCollectionType>,
    siteConfig: SiteConfigurationType,
    elasticQuery: string,
  ): Promise<Record<string, unknown>[]> {
    const lastChecked: number = subscription.last_checked ? subscription.last_checked : Math.floor(Date.now() / 1000);

    const elasticResponse: ElasticProxyJsonResponseType = await this.queryElasticProxy(
      siteConfig.elasticProxyUrl,
      elasticQuery,
    );

    const matchField = siteConfig.matchField;

    console.info(
      `Matched ${elasticResponse?.hits?.total?.value ?? 0} hits for ${subscription._id} from ${siteConfig.name}`,
    );

    return (elasticResponse?.hits?.hits ?? [])
      .filter((hit: { _source?: Record<string, unknown> }) => {
        const publicationStarts = hit?._source?.[matchField];
        if (!Array.isArray(publicationStarts) || publicationStarts.length === 0) {
          return false;
        }
        return (publicationStarts[0] as number) >= lastChecked;
      })
      .map((hit: { _source: Record<string, unknown> }) => hit._source);
  }
}
