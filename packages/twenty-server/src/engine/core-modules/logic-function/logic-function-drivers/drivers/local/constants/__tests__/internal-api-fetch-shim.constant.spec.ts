import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';

import { INTERNAL_API_FETCH_SHIM_SOURCE } from 'src/engine/core-modules/logic-function/logic-function-drivers/drivers/local/constants/internal-api-fetch-shim.constant';

type FetchCall = { input: unknown; init?: { headers?: Headers } };

const runShim = (env: Record<string, string>, nativeFetch?: typeof fetch) => {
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
    fetch: nativeFetch ?? fakeFetch,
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

  it('routes public API origin requests to the internal URL with forwarded headers', async () => {
    const { calls, fetch } = runShim(env);

    await fetch('https://crm.example.com/graphql?x=1', { method: 'POST' });

    expect(calls[0].input).toBe('http://server:3000/graphql?x=1');
    expect(calls[0].init?.headers?.get('x-forwarded-proto')).toBe('https');
    expect(calls[0].init?.headers?.get('x-forwarded-host')).toBe(
      'crm.example.com',
    );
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

  it('is a no-op when the internal URL has the public origin', () => {
    const { fetch, fakeFetch } = runShim({
      ...env,
      TWENTY_INTERNAL_API_URL: 'https://crm.example.com/',
    });

    expect(fetch).toBe(fakeFetch);
  });

  describe('against a real HTTP server', () => {
    let server: Server;
    let internalApiUrl: string;

    beforeAll(async () => {
      server = createServer((req, res) => {
        const chunks: Buffer[] = [];

        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              method: req.method,
              url: req.url,
              authorization: req.headers.authorization,
              forwardedProto: req.headers['x-forwarded-proto'],
              forwardedHost: req.headers['x-forwarded-host'],
              body: Buffer.concat(chunks).toString(),
            }),
          );
        });
      });

      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );

      internalApiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    const send = async (
      makeRequest: (fetch: typeof globalThis.fetch) => Promise<Response>,
    ) => {
      const { fetch } = runShim(
        { ...env, TWENTY_INTERNAL_API_URL: internalApiUrl },
        globalThis.fetch,
      );

      return (await makeRequest(fetch)).json();
    };

    it('keeps method, auth header and body of a string-URL request', async () => {
      const result = await send((fetch) =>
        fetch('https://crm.example.com/graphql', {
          method: 'POST',
          headers: { authorization: 'Bearer token' },
          body: '{"query":"{ a }"}',
        }),
      );

      expect(result).toMatchObject({
        method: 'POST',
        url: '/graphql',
        authorization: 'Bearer token',
        forwardedProto: 'https',
        forwardedHost: 'crm.example.com',
        body: '{"query":"{ a }"}',
      });
    });

    it('keeps method, headers and body of a Request object', async () => {
      const result = await send((fetch) =>
        fetch(
          new Request('https://crm.example.com/rest/people', {
            method: 'POST',
            headers: { authorization: 'Bearer request' },
            body: '{"name":"x"}',
          }),
        ),
      );

      expect(result).toMatchObject({
        method: 'POST',
        url: '/rest/people',
        authorization: 'Bearer request',
        body: '{"name":"x"}',
      });
    });
  });
});
