import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSite, site } from './site.ts';

test('offline tests use example hosts, even on an installed site', () => {
  assert.equal(site.testUrl, 'https://app-test.example.test');
  assert.deepEqual(parseSite(JSON.stringify(site)), site);
});

test('rejects credentials, host confusion and invalid image names', () => {
  for (const change of [{ testUrl: 'https://example.test/other' }, { consoleHost: site.reportHost },
    { litellm: 'https://test:example@llm.example.test' }, { image: 'image\nprivileged: true' }, { lanIp: 'invalid' }]) {
    assert.throws(() => parseSite(JSON.stringify({ ...site, ...change })));
  }
});
