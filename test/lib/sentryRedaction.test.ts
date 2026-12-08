import * as assert from 'node:assert';
import { describe, test } from 'node:test';
import type { ErrorEvent } from '@sentry/node';
import { redactSubscriberData } from '../../src/lib/sentryRedaction.ts';

const withRequestData = (data: unknown): ErrorEvent => ({ type: undefined, request: { data } });

describe('redactSubscriberData', () => {
  test('removes subscriber data from the request body', () => {
    const event = withRequestData(
      JSON.stringify({
        email: 'test@example.com',
        sms: '+358401234567',
        query: '/fi/search?street=Testikatu',
        search_description: 'Testikatu',
        elastic_query: 'eyJzaXplIjoxfQ==',
        site_id: 'kymp',
        lang: 'fi',
      }),
    );

    assert.deepStrictEqual(JSON.parse(redactSubscriberData(event).request?.data as string), {
      site_id: 'kymp',
      lang: 'fi',
    });
  });

  test('leaves other events as they are', () => {
    for (const data of [undefined, { email: 'test@example.com' }, '{"site_id":"kymp"}', 'null']) {
      const event = withRequestData(data);

      assert.deepStrictEqual(redactSubscriberData(event), withRequestData(data));
    }
  });

  test('removes a request body that cannot be read', () => {
    const cutOff = withRequestData(
      '{"email":"test@example.com","sms":"+358401234567","elastic_query":"eyJzaXplIjox...',
    );

    assert.strictEqual(redactSubscriberData(cutOff).request?.data, undefined);
  });
});
