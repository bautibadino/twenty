import { runInNewContext } from 'node:vm';

import { INTERNAL_API_FETCH_SHIM_SOURCE } from 'src/engine/core-modules/logic-function/logic-function-drivers/drivers/local/constants/internal-api-fetch-shim.constant';

type FetchCall = { input: unknown; init?: { headers?: Headers } };

const runShim = (env: Record<string, string>) => {
  const calls: FetchCall[] = [];
  const fakeFetch = (input: unknown, init?: { headers?: Headers }) => {
    calls.push({ input, init });

    return Promise.resolve('ok');
  };
  const sandbox = {
    process: { env },
    URL,
    Headers,
    Request,
    fetch: fakeFetch,
  } as Record<string, unknown>;

  sandbox.globalThis = sandbox;

  runInNewContext(INTERNAL_API_FETCH_SHIM_SOURCE, sandbox);

  return { calls, fetch: sandbox.fetch as typeof fetch, fakeFetch };
};

describe('INTERNAL_API_FETCH_SHIM_SOURCE', () => {
  const env = {
    TWENTY_API_URL: 'https://crm.example.com',
    TWENTY_INTERNAL_API_URL: 'http://server:3000',
  };

  it('routes public API origin requests to the internal URL keeping the public host', async () => {
    const { calls, fetch } = runShim(env);

    await fetch('https://crm.example.com/graphql?x=1', { method: 'POST' });

    expect(calls[0].input).toBe('http://server:3000/graphql?x=1');
    expect(calls[0].init?.headers?.get('host')).toBe('crm.example.com');
    expect(calls[0].init?.headers?.get('x-forwarded-proto')).toBe('https');
  });

  it('leaves other origins untouched', async () => {
    const { calls, fetch } = runShim(env);

    await fetch('https://graph.facebook.com/v20.0/me');

    expect(calls[0].input).toBe('https://graph.facebook.com/v20.0/me');
  });

  it('is a no-op without TWENTY_INTERNAL_API_URL', () => {
    const { fetch, fakeFetch } = runShim({
      TWENTY_API_URL: env.TWENTY_API_URL,
    });

    expect(fetch).toBe(fakeFetch);
  });
});
