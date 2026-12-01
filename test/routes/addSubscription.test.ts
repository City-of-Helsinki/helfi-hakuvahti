import * as assert from 'node:assert';
import { before, describe, mock, test } from 'node:test';
import { ObjectId } from '@fastify/mongodb';
import { SiteConfigurationLoader } from '../../src/lib/siteConfigurationLoader.ts';
import { Statistics } from '../../src/lib/statistics.ts';
import { SubscriptionStatus } from '../../src/types/subscription.ts';
import { build } from '../helper.ts';
import { captureSentryEvents } from '../lib/utils.ts';

const sentry = captureSentryEvents();

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const rejectedQueryResponse = (): Response =>
  new Response('{"error":{"type":"parsing_exception","reason":"unknown query [bogus]"}}', {
    status: 400,
    headers: { 'Content-Type': 'application/json' },
  });

const validPayload = {
  email: 'test@example.com',
  elastic_query: Buffer.from('{"query":{"match_all":{}}}').toString('base64'),
  query: '/search?q=test',
  site_id: 'rekry',
  lang: 'fi',
};

describe('/subscription', () => {
  // Set up fetch mocks for tests that need external API calls
  before(() => {
    // ATV and elastic proxy both use fetch; dispatch by URL.
    mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('/v1/documents/')) {
        return jsonResponse({
          id: 'mock-atv-document-id',
          draft: 'false',
          tos_function_id: 'test',
          tos_record_id: 'test',
        });
      }
      if (url.includes('_search')) {
        return jsonResponse({ hits: { hits: [] } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
  });

  test('rejects invalid input', async (t) => {
    const app = await build(t);

    const testCases = [
      {
        name: 'invalid email format',
        payload: { ...validPayload, email: 'invalid-email' },
        expectedError: 'Invalid email format',
      },
      {
        name: 'email with several recipients',
        payload: { ...validPayload, email: '"x" <victim1@example.com>, victim2@example.com, "y"@example.com' },
        expectedError: 'Invalid email format',
      },
      {
        name: 'email over 254 characters',
        payload: { ...validPayload, email: `${'a'.repeat(250)}@example.com` },
        expectedError: 'Invalid email format',
      },
      {
        name: 'query that is not a path or query string',
        payload: { ...validPayload, query: '@attacker.example/' },
      },
      {
        name: 'query with protocol-relative path',
        payload: { ...validPayload, query: '//attacker.example/' },
      },
      {
        name: 'query with backslash path',
        payload: { ...validPayload, query: '/\\attacker.example/' },
      },
      {
        name: 'query over 2048 characters',
        payload: { ...validPayload, query: `/search?q=${'a'.repeat(2048)}` },
      },
      {
        name: 'search_description over 999 characters',
        payload: { ...validPayload, search_description: 'a'.repeat(1000) },
      },
      {
        name: 'invalid SMS format',
        payload: { ...validPayload, sms: 'not-a-number' },
        expectedError: 'Invalid phone number format',
      },
      {
        name: 'invalid site_id',
        payload: { ...validPayload, site_id: 'nonexistent-site' },
        expectedError: 'Invalid site_id',
      },
      {
        // Resolves off Object.prototype on a plain lookup, so it has to be
        // rejected before the handler reaches ATV.
        name: 'site_id that is an inherited property name',
        payload: { ...validPayload, site_id: 'constructor' },
        expectedError: 'Invalid site_id',
      },
      {
        name: 'missing email',
        payload: { ...validPayload, email: undefined },
      },
      {
        name: 'missing elastic_query',
        payload: { ...validPayload, elastic_query: undefined },
      },
      {
        name: 'missing site_id',
        payload: { ...validPayload, site_id: undefined },
      },
    ];

    for (const { name, payload, expectedError } of testCases) {
      await t.test(name, async () => {
        const res = await app.inject({
          method: 'POST',
          url: '/subscription',
          headers: { Authorization: 'api-key test' },
          payload,
        });

        assert.strictEqual(res.statusCode, 400);

        if (expectedError) {
          const body = JSON.parse(res.body);
          assert.ok(body.error.includes(expectedError), `error should include "${expectedError}"`);
        }
      });
    }
  });

  test('accepts valid subscriptions', async (t) => {
    const app = await build(t);

    const testCases = [
      {
        name: 'email only',
        payload: validPayload,
      },
      {
        name: 'swedish language',
        payload: { ...validPayload, lang: 'sv' },
      },
      {
        name: 'empty query',
        payload: { ...validPayload, query: '' },
      },
      {
        name: 'query string only',
        payload: { ...validPayload, query: '?q=test' },
      },
      {
        name: 'query of exactly 2048 characters',
        payload: { ...validPayload, query: `/${'a'.repeat(2047)}` },
      },
      {
        name: 'search_description of exactly 999 characters',
        payload: { ...validPayload, search_description: 'a'.repeat(999) },
      },
      {
        name: 'email and SMS',
        payload: { ...validPayload, sms: '+358451234567' },
      },
      {
        name: 'with search_description',
        payload: { ...validPayload, search_description: 'My saved search' },
      },
      {
        name: 'with user_data_in_atv',
        payload: {
          ...validPayload,
          user_data_in_atv: 1,
        },
      },
      {
        name: 'with user_data_in_atv and search_description',
        payload: {
          ...validPayload,
          user_data_in_atv: 1,
          search_description: 'My saved search',
        },
      },
    ];

    for (const { name, payload } of testCases as {
      name: string;
      payload: typeof validPayload & { user_data_in_atv?: number; search_description?: string };
    }[]) {
      await t.test(name, async () => {
        const res = await app.inject({
          method: 'POST',
          url: '/subscription',
          headers: { Authorization: 'api-key test' },
          payload,
        });

        const body = JSON.parse(res.body);

        assert.strictEqual(res.statusCode, 200, `${name}: should return 200`);
        assert.strictEqual(body.acknowledged, true, `${name}: should be acknowledged`);
        assert.ok(body.insertedId, `${name}: should have insertedId`);

        // Verify MongoDB document was inserted.
        const collection = app.mongo.db?.collection('subscription');
        const subscription = await collection?.findOne({ _id: new ObjectId(body.insertedId) });

        assert.ok(subscription, `${name}: subscription should exist in MongoDB`);
        assert.strictEqual(subscription.lang, payload.lang, `${name}: lang should match`);
        assert.strictEqual(subscription.email, 'mock-atv-document-id', `${name}: email should be ATV document ID`);
        assert.strictEqual(subscription.atv_id, 'mock-atv-document-id', `${name}: atv_id should be ATV document ID`);
        assert.strictEqual(subscription.status, SubscriptionStatus.INACTIVE);
        assert.strictEqual(subscription.site_id, payload.site_id);
        assert.strictEqual(subscription.lang, payload.lang);

        if (payload.user_data_in_atv) {
          assert.strictEqual(subscription.elastic_query, '', `${name}: elastic_query should be empty`);
          assert.strictEqual(subscription.query, '', `${name}: query should be empty`);
          assert.strictEqual(subscription.search_description, '', `${name}: search_description should be empty`);
          assert.strictEqual(subscription.user_data_in_atv, 1, `${name}: user_data_in_atv should be 1`);
        } else {
          assert.strictEqual(subscription.elastic_query, payload.elastic_query, `${name}: elastic_query should match`);
          assert.strictEqual(subscription.query, payload.query, `${name}: query should match`);
        }

        // Verify delete_after is set correctly (created + maxAge days)
        assert.ok(subscription.delete_after, `${name}: delete_after should be set`);
        assert.ok(
          subscription.delete_after.getTime() > subscription.created.getTime(),
          `${name}: delete_after should be after created date`,
        );
      });
    }
  });

  test('counts the signup against the site and language', async (t) => {
    const app = await build(t);
    const statistics = app.mongo.db?.collection('statistics');
    const _id = `rekry:${Statistics.day()}`;

    await statistics?.deleteOne({ _id });

    const res = await app.inject({
      method: 'POST',
      url: '/subscription',
      headers: { Authorization: 'api-key test' },
      payload: { ...validPayload, lang: 'sv' },
    });

    assert.strictEqual(res.statusCode, 200);

    const counters = await statistics?.findOne({ _id });
    assert.strictEqual(counters?.events?.created, 1);
    assert.strictEqual(counters?.lang?.sv?.created, 1);
  });

  test('gives the ATV document the same delete_after as the subscription', async (t) => {
    const atvDeleteAfter: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, opts?: RequestInit) => {
      if (url.includes('/v1/documents/')) {
        atvDeleteAfter.push(String((opts?.body as FormData).get('delete_after')));
        return jsonResponse({ id: 'mock-atv-document-id' });
      }
      if (url.includes('_search')) {
        return jsonResponse({ hits: { hits: [] } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const app = await build(t);
    // etusivu keeps subscriptions longer than the 90 days ATV documents used to get.
    const { maxAge } = SiteConfigurationLoader.getConfiguration('etusivu').subscription;

    const res = await app.inject({
      method: 'POST',
      url: '/subscription',
      headers: { Authorization: 'api-key test' },
      payload: { ...validPayload, site_id: 'etusivu' },
    });

    assert.strictEqual(res.statusCode, 200);

    const subscription = await app.mongo.db
      ?.collection('subscription')
      .findOne({ _id: new ObjectId(JSON.parse(res.body).insertedId) });
    assert.ok(subscription);

    const expected = new Date(subscription.created);
    expected.setDate(expected.getDate() + maxAge);

    assert.strictEqual(subscription.delete_after.toISOString(), expected.toISOString());
    assert.deepStrictEqual(atvDeleteAfter, [expected.toISOString().substring(0, 10)]);
  });
});

describe('/subscription plugin failures', () => {
  test('handles ATV failure', async (t) => {
    // Mock ATV to fail
    mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('/v1/documents/')) {
        throw new Error('ATV service unavailable');
      }
      if (url.includes('_search')) {
        return jsonResponse({ hits: { hits: [] } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const app = await build(t);
    await sentry.take();

    const res = await app.inject({
      method: 'POST',
      url: '/subscription',
      headers: { Authorization: 'api-key test' },
      payload: validPayload,
    });

    assert.strictEqual(res.statusCode, 500);
    const body = JSON.parse(res.body);
    assert.ok(body.error);
    // The response cannot tell why, so Sentry must.
    assert.deepStrictEqual(await sentry.take(), ['Error: ATV request failed <- Error: ATV service unavailable']);
  });

  test('rejects a query that Elasticsearch rejects', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('_search')) {
        return rejectedQueryResponse();
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const app = await build(t);
    await sentry.take();

    const res = await app.inject({
      method: 'POST',
      url: '/subscription',
      headers: { Authorization: 'api-key test' },
      payload: validPayload,
    });

    assert.strictEqual(res.statusCode, 400);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.error, 'Invalid elastic_query: Elasticsearch rejected the query');
    assert.deepStrictEqual(await sentry.take(), []);
  });

  test('does not add the subscription when the Elasticsearch proxy is unavailable', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('_search')) {
        throw new TypeError('fetch failed');
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const app = await build(t);
    await sentry.take();

    const res = await app.inject({
      method: 'POST',
      url: '/subscription',
      headers: { Authorization: 'api-key test' },
      payload: validPayload,
    });

    assert.strictEqual(res.statusCode, 502);
    assert.deepStrictEqual(JSON.parse(res.body), { error: 'Search service unavailable. Subscription not added.' });
    const [{ reported, fingerprint, tags }] = await sentry.takeGrouping();
    assert.match(
      reported,
      /^ElasticProxyError: Elasticsearch proxy \S+\/_search request failed <- TypeError: fetch failed$/,
    );
    assert.deepStrictEqual(fingerprint, ['elastic-proxy', 'rekry', 'network']);
    assert.deepStrictEqual(tags, { site_id: 'rekry', elastic_proxy_error: 'network' });
  });

  test('validates the Elasticsearch query when the URL has a query string or encoding', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.includes('/v1/documents/')) {
        return jsonResponse({ id: 'mock-atv-document-id' });
      }
      if (url.includes('_search')) {
        return rejectedQueryResponse();
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const app = await build(t);

    for (const url of ['/subscription?x=1', '/%73ubscription']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { Authorization: 'api-key test' },
        payload: validPayload,
      });

      assert.strictEqual(res.statusCode, 400, url);
      assert.ok(JSON.parse(res.body).error.includes('elastic_query'), url);
    }
  });
});
