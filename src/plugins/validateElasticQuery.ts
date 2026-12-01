import * as Sentry from '@sentry/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ElasticProxyError, elasticProxyCaptureContext } from '../lib/elasticProxyError.ts';
import { SiteConfigurationLoader } from '../lib/siteConfigurationLoader.ts';
import type { SubscriptionRequestType } from '../types/subscription.ts';

export type ValidateElasticQueryPluginOptions = Record<string, never>;

/**
 * Pre-handler hook to validate Elastic queries before saving subscriptions.
 * This prevents broken queries from being saved in the database.
 *
 * @param request - the request object
 * @param fastify - fastify instance
 */
const validateElasticQueryHook = async (request: FastifyRequest, fastify: FastifyInstance) => {
  try {
    // Only run on POST requests to /subscription endpoint. The route pattern is
    // used because request.url keeps the query string and percent-encoding.
    if (request.method !== 'POST' || request.routeOptions.url !== '/subscription') {
      return;
    }

    const body: Partial<SubscriptionRequestType> = request.body as Partial<SubscriptionRequestType>;
    const siteId = body.site_id;
    const elasticQuery = body.elastic_query;

    if (!siteId) {
      throw new Error('site_id is required');
    }

    if (!elasticQuery) {
      throw new Error('elastic_query is required');
    }

    const siteConfig = SiteConfigurationLoader.getConfiguration(siteId);

    // Decode elastic_query
    const decodedQuery = fastify.b64decode(elasticQuery);

    // Validate the query by executing it against Elastic
    await fastify.queryElasticProxy(siteConfig.elasticProxyUrl, decodedQuery);

    request.elasticQueryValidation = {
      isValid: true,
    };
  } catch (error) {
    if (error instanceof ElasticProxyError && error.kind !== 'rejected') {
      const siteId = String((request.body as Partial<SubscriptionRequestType>).site_id);
      fastify.log.error({ err: error }, 'Elasticsearch proxy unavailable during query validation');
      Sentry.captureException(error, elasticProxyCaptureContext(error, siteId));

      request.elasticQueryValidation = {
        isValid: false,
        statusCode: 502,
        error: 'Search service unavailable. Subscription not added.',
      };
      return;
    }

    let errorMessage = error instanceof Error ? error.message : 'Unknown error validating Elastic query';
    if (error instanceof ElasticProxyError) {
      errorMessage = 'Elasticsearch rejected the query';
    }
    fastify.log.error({ err: error }, 'Elastic query validation failed');

    request.elasticQueryValidation = {
      isValid: false,
      statusCode: 400,
      error: `Invalid elastic_query: ${errorMessage || 'Query validation failed'}`,
    };
  }
};

export default fp<ValidateElasticQueryPluginOptions>(async (fastify, _opts) => {
  fastify.addHook('preHandler', async (request) => {
    await validateElasticQueryHook(request, fastify);
  });
});

declare module 'fastify' {
  export interface FastifyRequest {
    elasticQueryValidation?: { isValid: true } | { isValid: false; statusCode: 400 | 502; error: string };
  }
}
