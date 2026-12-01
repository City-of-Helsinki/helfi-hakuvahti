import fp from 'fastify-plugin';
import { ElasticProxyError, type ElasticProxyErrorKind } from '../lib/elasticProxyError.ts';
import type { ElasticProxyJsonResponseType } from '../types/elasticproxy.ts';

// Query Elastic Proxy

export type ElasticProxyPluginOptions = Record<string, never>;

export const ELASTIC_PROXY_TIMEOUT_MS = 4000;

const MAX_ERROR_BODY_LENGTH = 500;

const requestFailed = (url: string, error: unknown): ElasticProxyError =>
  error instanceof Error && error.name === 'TimeoutError'
    ? new ElasticProxyError(
        `Elasticsearch proxy ${url} did not respond within ${ELASTIC_PROXY_TIMEOUT_MS} ms`,
        'timeout',
        undefined,
        { cause: error },
      )
    : new ElasticProxyError(`Elasticsearch proxy ${url} request failed`, 'network', undefined, { cause: error });

const errorResponse = async (url: string, response: Response): Promise<ElasticProxyError> => {
  const { status } = response;

  if (status >= 300 && status < 400) {
    const location = response.headers.get('location') ?? 'unknown location';
    return new ElasticProxyError(
      `Elasticsearch proxy ${url} responded ${status} (redirect to ${location})`,
      'redirect',
      status,
    );
  }

  const kind: ElasticProxyErrorKind = status === 400 ? 'rejected' : 'http-error';
  let message = `Elasticsearch proxy ${url} responded ${status}`;

  if (response.headers.get('content-type')?.includes('application/json')) {
    const body = await response.text().catch(() => '');
    message += `: ${body.slice(0, MAX_ERROR_BODY_LENGTH)}`;
  }

  return new ElasticProxyError(message, kind, status);
};

/**
 * Sends a query to the ElasticSearch proxy.
 * @param {string} elasticProxyBaseUrl - The base URL of the ElasticSearch proxy.
 * @param {string} elasticQueryJson - The JSON string representing the ElasticSearch query.
 * @return {Promise<ElasticProxyJsonResponseType>} The response data from the ElasticSearch proxy.
 */
const queryElasticProxy = async (
  elasticProxyBaseUrl: string,
  elasticQueryJson: string,
): Promise<ElasticProxyJsonResponseType> => {
  if (!elasticProxyBaseUrl) {
    throw new Error('elasticProxyBaseUrl is required');
  }

  // Elastic proxy supports ndjson (multipart json requests) or single json searches
  const elasticProxyUrl: string =
    elasticProxyBaseUrl + (elasticQueryJson.startsWith('{}\n') ? '/_msearch' : '/_search');
  const contentType: string = elasticQueryJson.startsWith('{}\n') ? 'application/x-ndjson' : 'application/json';

  let response: Response;
  let body: string;
  try {
    response = await fetch(elasticProxyUrl, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
      },
      // ElasticProxy requests must terminate to newline or server returns Bad request
      body: elasticQueryJson + (elasticQueryJson.endsWith('\n') ? '' : '\n'),
      redirect: 'manual',
      signal: AbortSignal.timeout(ELASTIC_PROXY_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw await errorResponse(elasticProxyUrl, response);
    }

    body = await response.text();
  } catch (error) {
    throw error instanceof ElasticProxyError ? error : requestFailed(elasticProxyUrl, error);
  }

  try {
    return JSON.parse(body) as ElasticProxyJsonResponseType;
  } catch (error) {
    throw new ElasticProxyError(
      `Elasticsearch proxy ${elasticProxyUrl} responded ${response.status} with invalid JSON (content-type ${response.headers.get('content-type') ?? 'none'})`,
      'invalid-response',
      response.status,
      { cause: error },
    );
  }
};

export default fp<ElasticProxyPluginOptions>(async (fastify, _opts) => {
  fastify.decorate('queryElasticProxy', queryElasticProxy);
});

declare module 'fastify' {
  export interface FastifyInstance {
    queryElasticProxy(elasticProxyBaseUrl: string, elasticQueryJson: string): Promise<ElasticProxyJsonResponseType>;
  }
}
