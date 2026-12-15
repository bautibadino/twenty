import { runInNewContext } from 'node:vm';

import { RATE_LIMIT_RETRY_FETCH_SHIM_SOURCE } from 'src/engine/core-modules/logic-function/logic-function-drivers/drivers/local/constants/rate-limit-retry-fetch-shim.constant';

type FetchCall = { input: unknown; init?: RequestInit };

const API_URL = 'https://crm.example.com';

const jsonResponse = (payload: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    ...init,
  });

const rateLimitedGraphqlResponse = (retryAfterMs: number) =>
  jsonResponse({
    data: null,
    errors: [
      {
        message: 'Rate limit exceeded for application: 500 requests per 60s.',
        extensions: { code: 'RATE_LIMITED', retryAfterMs },
      },
    ],
  });

const okGraphqlResponse = () =>
  jsonResponse({ data: { notes: { edges: [] } } });

const rateLimitedRestResponse = (retryAfterSeconds: string) =>
  new Response('{"statusCode":429,"error":"RATE_LIMITED"}', {
    status: 429,
    headers: {
      'retry-after': retryAfterSeconds,
      'x-ratelimit-limit': '500',
      'x-ratelimit-remaining': '0',
    },
  });

const runShim = (
  responses: Array<() => Response>,
  env: Record<string, string> = { TWENTY_API_URL: API_URL },
  { holdWaits = false }: { holdWaits?: boolean } = {},
) => {
  const calls: FetchCall[] = [];
  const waits: number[] = [];
  // Jest fakes timers globally; record each wait and, unless the test holds
  // them to abort meanwhile, resolve it at once
  const recordingSetTimeout = (callback: () => void, ms: number) => {
    waits.push(ms);

    if (!holdWaits) {
      callback();
    }

    return waits.length;
  };
  const fakeFetch = async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init });

    const next = responses.shift();

    if (!next) {
      throw new Error('Unexpected fetch call');
    }

    return next();
  };
  const sandbox = {
    process: { env },
    URL,
    Request,
    Response,
    setTimeout: recordingSetTimeout,
    clearTimeout: () => {},
    TextDecoder,
    fetch: fakeFetch,
  } as Record<string, unknown>;

  sandbox.globalThis = sandbox;

  runInNewContext(RATE_LIMIT_RETRY_FETCH_SHIM_SOURCE, sandbox);

  return { calls, waits, fetch: sandbox.fetch as typeof fetch, fakeFetch };
};

describe('RATE_LIMIT_RETRY_FETCH_SHIM_SOURCE', () => {
  it('resends a GraphQL call refused by the speed limit and returns the next answer', async () => {
    const { calls, fetch } = runShim([
      () => rateLimitedGraphqlResponse(10),
      () => okGraphqlResponse(),
    ]);

    const response = await fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{"query":"{ notes { edges { node { id } } } }"}',
    });

    expect(await response.json()).toEqual({ data: { notes: { edges: [] } } });
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.body).toBe(calls[0].init?.body);
  });

  it('waits the time the server asked for, plus less than 100 ms of jitter', async () => {
    const { waits, fetch } = runShim([
      () => rateLimitedGraphqlResponse(200),
      () => okGraphqlResponse(),
    ]);

    await fetch(`${API_URL}/graphql`, { method: 'POST', body: '{}' });

    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(200);
    expect(waits[0]).toBeLessThan(300);
  });

  it('waits at least 50 ms even when told to retry at once', async () => {
    const { waits, fetch } = runShim([
      () => rateLimitedGraphqlResponse(0),
      () => okGraphqlResponse(),
    ]);

    await fetch(`${API_URL}/graphql`, { method: 'POST', body: '{}' });

    expect(waits[0]).toBeGreaterThanOrEqual(50);
  });

  it('stops after three retries and returns the last refusal', async () => {
    const { calls, fetch } = runShim([
      () => rateLimitedGraphqlResponse(1),
      () => rateLimitedGraphqlResponse(1),
      () => rateLimitedGraphqlResponse(1),
      () => rateLimitedGraphqlResponse(1),
    ]);

    const response = await fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{}',
    });
    const payload = await response.json();

    expect(calls).toHaveLength(4);
    expect(payload.errors[0].extensions.code).toBe('RATE_LIMITED');
  });

  it('does not wait longer than the total budget', async () => {
    const { calls, waits, fetch } = runShim([
      () => rateLimitedGraphqlResponse(2000),
      () => rateLimitedGraphqlResponse(2000),
      () => rateLimitedGraphqlResponse(6000),
    ]);

    const response = await fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{}',
    });

    expect(calls).toHaveLength(3);
    expect(waits.reduce((total, wait) => total + wait, 0)).toBeLessThanOrEqual(
      5000,
    );
    expect((await response.json()).errors[0].extensions.retryAfterMs).toBe(
      6000,
    );
  });

  it('never resends when a root field already returned data', async () => {
    const { calls, fetch } = runShim([
      () =>
        jsonResponse({
          data: { createNote: { id: 'note-1' }, updateNotes: null },
          errors: [
            {
              message: 'Rate limit exceeded',
              extensions: { code: 'RATE_LIMITED', retryAfterMs: 10 },
            },
          ],
        }),
    ]);

    const response = await fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{}',
    });

    expect(calls).toHaveLength(1);
    expect((await response.json()).data.createNote).toEqual({ id: 'note-1' });
  });

  it('never resends when another error comes with the refusal', async () => {
    const { calls, fetch } = runShim([
      () =>
        jsonResponse({
          data: null,
          errors: [
            { extensions: { code: 'RATE_LIMITED', retryAfterMs: 10 } },
            { extensions: { code: 'BAD_USER_INPUT' } },
          ],
        }),
    ]);

    await fetch(`${API_URL}/graphql`, { method: 'POST', body: '{}' });

    expect(calls).toHaveLength(1);
  });

  it('never resends a refusal that does not say when to retry', async () => {
    const { calls, fetch } = runShim([
      () =>
        jsonResponse({
          data: null,
          errors: [{ extensions: { code: 'RATE_LIMITED' } }],
        }),
    ]);

    await fetch(`${API_URL}/graphql`, { method: 'POST', body: '{}' });

    expect(calls).toHaveLength(1);
  });

  it('resends a REST call answered with 429 after its Retry-After', async () => {
    const { calls, fetch } = runShim([
      () => rateLimitedRestResponse('0'),
      () => new Response('{"data":{}}', { status: 200 }),
    ]);

    const response = await fetch(`${API_URL}/rest/people`);

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('hands back a REST 429 without Retry-After unchanged', async () => {
    const { calls, fetch } = runShim([
      () => new Response('{"statusCode":429}', { status: 429 }),
    ]);

    const response = await fetch(`${API_URL}/rest/people`);

    expect(response.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it('hands back a 429 without the rate-limit headers unchanged', async () => {
    const { calls, fetch } = runShim([
      () =>
        new Response('{"statusCode":429}', {
          status: 429,
          headers: { 'retry-after': '0' },
        }),
    ]);

    const response = await fetch(`${API_URL}/rest/people`);

    expect(response.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it('never resends a call to a route trigger, whose function may already have run', async () => {
    const { calls, fetch } = runShim([() => rateLimitedRestResponse('0')]);

    const response = await fetch(`${API_URL}/s/fathom/webhook`, {
      method: 'POST',
      body: '{"event":"created"}',
    });

    expect(response.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it('resends a Request object without a body', async () => {
    const { calls, fetch } = runShim([
      () => rateLimitedRestResponse('0'),
      () => new Response('{"data":{}}', { status: 200 }),
    ]);

    const response = await fetch(new Request(`${API_URL}/rest/people`));

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('never resends a Request object that carries its own body', async () => {
    const { calls, fetch } = runShim([() => rateLimitedGraphqlResponse(1)]);

    await fetch(
      new Request(`${API_URL}/graphql`, { method: 'POST', body: '{"a":1}' }),
    );

    expect(calls).toHaveLength(1);
  });

  it('resends a used Request object whose body is replaced by init.body', async () => {
    const { calls, fetch } = runShim([
      () => rateLimitedGraphqlResponse(1),
      () => okGraphqlResponse(),
    ]);
    const usedRequest = new Request(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{"a":1}',
    });

    await usedRequest.text();

    const response = await fetch(usedRequest, { body: '{"b":2}' });

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.body).toBe('{"b":2}');
  });

  it('stops waiting and rejects as soon as the signal is aborted', async () => {
    const { calls, waits, fetch } = runShim(
      [() => rateLimitedGraphqlResponse(1000)],
      undefined,
      { holdWaits: true },
    );
    const abortController = new AbortController();

    const pending = fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{}',
      signal: abortController.signal,
    });

    // Jest fakes timers globally, so let the shim reach its wait through
    // microtasks only
    for (let tick = 0; tick < 1000 && waits.length === 0; tick++) {
      await Promise.resolve();
    }

    expect(waits).toHaveLength(1);

    abortController.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(1);
  });

  it('does not inspect a GraphQL answer larger than a refusal can be', async () => {
    const largePayload = {
      data: null,
      errors: [
        {
          message: 'x'.repeat(20 * 1024),
          extensions: { code: 'RATE_LIMITED', retryAfterMs: 1 },
        },
      ],
    };
    const { calls, fetch } = runShim([
      () =>
        new Response(JSON.stringify(largePayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ]);

    const response = await fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: '{}',
    });

    expect(calls).toHaveLength(1);
    expect((await response.json()).errors[0].message).toHaveLength(20 * 1024);
  });

  it('exposes the unwrapped fetch for callers that retry on their own', () => {
    const { fetch, fakeFetch } = runShim([]);

    expect(
      (fetch as unknown as Record<symbol, unknown>)[
        Symbol.for('twenty.logicFunction.fetchWithoutRateLimitRetry')
      ],
    ).toBe(fakeFetch);
  });

  it('leaves other origins untouched', async () => {
    const { calls, fetch } = runShim([() => new Response('', { status: 429 })]);

    const response = await fetch('https://graph.facebook.com/v20.0/me');

    expect(response.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it('never resends a request whose body is a stream', async () => {
    const { calls, fetch } = runShim([() => rateLimitedGraphqlResponse(1)]);

    await fetch(`${API_URL}/graphql`, {
      method: 'POST',
      body: new ReadableStream(),
      duplex: 'half',
    } as RequestInit);

    expect(calls).toHaveLength(1);
  });

  it('is a no-op without TWENTY_API_URL', () => {
    const { fetch, fakeFetch } = runShim([], {});

    expect(fetch).toBe(fakeFetch);
  });
});
