import * as assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { ElasticProxyError, elasticProxyCaptureContext } from '../../src/lib/elasticProxyError.ts';
import elasticproxy, { ELASTIC_PROXY_TIMEOUT_MS } from '../../src/plugins/elasticproxy.ts';

const failure = async (query: Promise<unknown>): Promise<ElasticProxyError> => {
  try {
    await query;
  } catch (error) {
    assert.ok(error instanceof ElasticProxyError, `Expected ElasticProxyError, got ${error}`);
    return error;
  }

  assert.fail('The query should fail');
};

describe('queryElasticProxy', () => {
  let app: FastifyInstance;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? '';

      if (path.startsWith('/redirect/')) {
        res.writeHead(302, { Location: 'https://kopio.hel.fi/mobilenote_data/_search' });
        res.end();
      } else if (path.startsWith('/rejected/')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"error":{"type":"parsing_exception","reason":"unknown query [bogus]"}}');
      } else if (path.startsWith('/error-page/')) {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('<html>Sivustolla on häiriö</html>');
      } else if (path.startsWith('/html/')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>maintenance</html>');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"took":1,"hits":{"total":{"value":0},"hits":[]}}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    app = Fastify();
    await app.register(elasticproxy);
    await app.ready();
  });

  after(async () => {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  });

  test('returns the search response', async () => {
    const response = await app.queryElasticProxy(`${baseUrl}/ok`, '{"size":0}');

    assert.deepStrictEqual(response.hits, { total: { value: 0 }, hits: [] });
  });

  test('reports a redirect with its target instead of following it', async () => {
    const error = await failure(app.queryElasticProxy(`${baseUrl}/redirect`, '{"size":0}'));

    assert.strictEqual(
      error.message,
      `Elasticsearch proxy ${baseUrl}/redirect/_search responded 302 (redirect to https://kopio.hel.fi/mobilenote_data/_search)`,
    );
    assert.strictEqual(error.kind, 'redirect');
    assert.strictEqual(error.status, 302);
    assert.strictEqual(error.isProxyFailure, true);
  });

  test('reports a rejected query with the reason Elasticsearch gives', async () => {
    const error = await failure(app.queryElasticProxy(`${baseUrl}/rejected`, '{"query":{"bogus":{}}}'));

    assert.strictEqual(
      error.message,
      `Elasticsearch proxy ${baseUrl}/rejected/_search responded 400: {"error":{"type":"parsing_exception","reason":"unknown query [bogus]"}}`,
    );
    assert.strictEqual(error.kind, 'rejected');
    assert.strictEqual(error.isProxyFailure, false);
  });

  test('leaves an HTML error page out of the message', async () => {
    const error = await failure(app.queryElasticProxy(`${baseUrl}/error-page`, '{"size":0}'));

    assert.strictEqual(error.message, `Elasticsearch proxy ${baseUrl}/error-page/_search responded 503`);
    assert.strictEqual(error.kind, 'http-error');
    assert.strictEqual(error.isProxyFailure, true);
  });

  test('reports a response that is not JSON', async () => {
    const error = await failure(app.queryElasticProxy(`${baseUrl}/html`, '{"size":0}'));

    assert.strictEqual(
      error.message,
      `Elasticsearch proxy ${baseUrl}/html/_search responded 200 with invalid JSON (content-type text/html)`,
    );
    assert.strictEqual(error.kind, 'invalid-response');
    assert.ok(error.cause instanceof SyntaxError);
  });

  test('keeps the network error as the cause', async () => {
    const error = await failure(app.queryElasticProxy('http://127.0.0.1:1/index', '{"size":0}'));

    assert.strictEqual(error.message, 'Elasticsearch proxy http://127.0.0.1:1/index/_search request failed');
    assert.strictEqual(error.kind, 'network');
    assert.ok(error.cause instanceof TypeError);
  });

  test('reports a timeout', async (t) => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw timeout;
    });

    const error = await failure(app.queryElasticProxy('https://proxy.example/index', '{"size":0}'));

    assert.strictEqual(
      error.message,
      `Elasticsearch proxy https://proxy.example/index/_search did not respond within ${ELASTIC_PROXY_TIMEOUT_MS} ms`,
    );
    assert.strictEqual(error.kind, 'timeout');
    assert.strictEqual(error.cause, timeout);
    assert.ok(fetchMock.mock.calls[0].arguments[1]?.signal instanceof AbortSignal);
  });

  test('sends ndjson queries to _msearch', async (t) => {
    const fetchMock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response('{"responses":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );

    await app.queryElasticProxy('https://proxy.example/index', '{}\n{"size":0}');

    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.strictEqual(url, 'https://proxy.example/index/_msearch');
    assert.strictEqual((init?.headers as Record<string, string>)['Content-Type'], 'application/x-ndjson');
  });

  test('requires the proxy URL', async () => {
    await assert.rejects(app.queryElasticProxy('', '{"size":0}'), { message: 'elasticProxyBaseUrl is required' });
  });
});

describe('elasticProxyCaptureContext', () => {
  test('groups by site and kind, with the status when there is one', () => {
    const redirect = new ElasticProxyError('redirected', 'redirect', 302);
    const network = new ElasticProxyError('failed', 'network');

    assert.deepStrictEqual(elasticProxyCaptureContext(redirect, 'kymp'), {
      tags: { site_id: 'kymp', elastic_proxy_error: 'redirect', http_status: '302' },
      fingerprint: ['elastic-proxy', 'kymp', 'redirect'],
    });
    assert.deepStrictEqual(elasticProxyCaptureContext(network, 'kymp'), {
      tags: { site_id: 'kymp', elastic_proxy_error: 'network' },
      fingerprint: ['elastic-proxy', 'kymp', 'network'],
    });
  });
});
