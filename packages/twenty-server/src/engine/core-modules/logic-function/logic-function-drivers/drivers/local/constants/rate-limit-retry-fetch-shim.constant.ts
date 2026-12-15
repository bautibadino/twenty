// CommonJS source injected into the local logic-function runner, after the
// internal API fetch shim so that it wraps the (possibly rewritten) fetch.
//
// Every application shares one API speed bucket (see
// APPLICATION_API_RATE_LIMITING_LIMIT). A call refused by that bucket fails
// before the server does any work, and the server says how long to wait
// (retryAfterMs in the GraphQL error extensions, Retry-After on REST 429s).
// Without this shim a function whose calls arrive in a burst dies on the first
// refusal, often between taking and releasing a lock or lease. This shim waits
// as told and resends, at most MAX_RETRIES times and MAX_TOTAL_WAIT_MS in total,
// then hands the last refusal back unchanged.
//
// Only requests to the public API origin (TWENTY_API_URL) are touched, and
// never route triggers (/s/...): a function behind a route can run, write, and
// still answer 429 with Retry-After, so resending would run it again. A REST
// 429 is resent only when it carries the X-RateLimit-Limit header that the
// usage-limit filter adds. A GraphQL response is resent only when every error
// is a RATE_LIMITED refusal and no root field returned data, so a multi-field
// mutation whose first field already ran is never sent twice. Only the first
// few KB of a GraphQL answer are inspected, since a refusal is always small.
//
// Requests whose body is a stream, and Request objects that carry their own
// body, cannot be replayed without holding a copy of the body, so they are
// never retried. Aborting the request's signal also ends a pending wait.
//
// Code that already retries rate-limited calls with its own budget can reach
// the unwrapped fetch through
// globalThis.fetch[Symbol.for('twenty.logicFunction.fetchWithoutRateLimitRetry')]
// so the two layers do not multiply each other's attempts and waits.
export const RATE_LIMIT_RETRY_FETCH_SHIM_SOURCE = `
(() => {
  const publicApiUrl = process.env.TWENTY_API_URL;

  if (!publicApiUrl || typeof globalThis.fetch !== 'function') {
    return;
  }

  let publicOrigin;

  try {
    publicOrigin = new URL(publicApiUrl).origin;
  } catch {
    return;
  }

  const MAX_RETRIES = 3;
  const MAX_TOTAL_WAIT_MS = 5000;
  const MIN_WAIT_MS = 50;
  const MAX_JITTER_MS = 100;
  const MAX_INSPECTED_BODY_BYTES = 16 * 1024;
  const ROUTE_TRIGGER_PATH_PREFIX = '/s/';
  const FETCH_WITHOUT_RETRY_KEY = Symbol.for(
    'twenty.logicFunction.fetchWithoutRateLimitRetry',
  );

  const innerFetch = globalThis.fetch;

  const getAbortReason = (signal) => {
    if (signal.reason !== undefined) {
      return signal.reason;
    }

    const error = new Error('This operation was aborted');

    error.name = 'AbortError';

    return error;
  };

  const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(getAbortReason(signal));

        return;
      }

      const onAbort = () => {
        clearTimeout(timer);
        reject(getAbortReason(signal));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      signal?.addEventListener('abort', onAbort, { once: true });
    });

  // Reads at most MAX_INSPECTED_BODY_BYTES of a copy of the body, or returns
  // null when the body is larger than that or cannot be read.
  const readSmallBodyText = async (response) => {
    const contentLength = Number(response.headers.get('content-length'));

    if (Number.isFinite(contentLength) && contentLength > MAX_INSPECTED_BODY_BYTES) {
      return null;
    }

    let reader;

    try {
      reader = response.clone().body?.getReader();
    } catch {
      return null;
    }

    if (!reader) {
      return '';
    }

    const decoder = new TextDecoder();
    let byteCount = 0;
    let text = '';

    try {
      for (;;) {
        const { done, value } = await reader.read();

        if (done) {
          return text + decoder.decode();
        }

        byteCount += value.byteLength;

        if (byteCount > MAX_INSPECTED_BODY_BYTES) {
          reader.cancel().catch(() => {});

          return null;
        }

        text += decoder.decode(value, { stream: true });
      }
    } catch {
      return null;
    }
  };

  const parseUrl = (input) => {
    try {
      return new URL(
        typeof input === 'string' || input instanceof URL ? input : input.url,
      );
    } catch {
      return null;
    }
  };

  const isStreamBody = (body) =>
    body !== null &&
    typeof body === 'object' &&
    (typeof body.getReader === 'function' ||
      typeof body[Symbol.asyncIterator] === 'function');

  const isRateLimitedGraphqlPayload = (payload) => {
    if (
      payload === null ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      !Array.isArray(payload.errors) ||
      payload.errors.length === 0
    ) {
      return false;
    }

    const allErrorsRateLimited = payload.errors.every(
      (error) => error?.extensions?.code === 'RATE_LIMITED',
    );

    const noRootFieldResolved =
      payload.data === null ||
      payload.data === undefined ||
      Object.values(payload.data).every((value) => value === null);

    return allErrorsRateLimited && noRootFieldResolved;
  };

  // Returns how long the server asked to wait, or null when the response is
  // not a speed-limit refusal that is safe to resend.
  const getRetryAfterMs = async (response, requestUrl) => {
    if (response.status === 429) {
      if (!response.headers.has('x-ratelimit-limit')) {
        return null;
      }

      const retryAfterHeader = response.headers.get('retry-after');

      if (retryAfterHeader === null || retryAfterHeader.trim() === '') {
        return null;
      }

      const retryAfterSeconds = Number(retryAfterHeader);

      return Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
        ? retryAfterSeconds * 1000
        : null;
    }

    if (
      response.status !== 200 ||
      !requestUrl.pathname.endsWith('/graphql') ||
      !(response.headers.get('content-type') ?? '').includes('json')
    ) {
      return null;
    }

    const text = await readSmallBodyText(response);

    if (text === null || !text.includes('RATE_LIMITED')) {
      return null;
    }

    let payload;

    try {
      payload = JSON.parse(text);
    } catch {
      return null;
    }

    if (!isRateLimitedGraphqlPayload(payload)) {
      return null;
    }

    const retryAfterMsValues = payload.errors.map(
      (error) => error.extensions.retryAfterMs,
    );

    if (
      !retryAfterMsValues.every(
        (value) => typeof value === 'number' && Number.isFinite(value),
      )
    ) {
      return null;
    }

    return Math.max(0, ...retryAfterMsValues);
  };

  const fetchWithRateLimitRetry = async (input, init) => {
    const requestUrl = parseUrl(input);

    if (
      requestUrl === null ||
      requestUrl.origin !== publicOrigin ||
      requestUrl.pathname.startsWith(ROUTE_TRIGGER_PATH_PREFIX) ||
      isStreamBody(init?.body)
    ) {
      return innerFetch(input, init);
    }

    const isRequestInput =
      typeof Request === 'function' && input instanceof Request;
    const hasInitBody = init?.body !== undefined && init?.body !== null;

    // A Request with its own body is consumed by the first send; replaying it
    // would mean keeping a full copy of a body that may be a large stream.
    // When init.body is given, it replaces the Request body, so the Request
    // itself is never read and can be sent again as is.
    if (isRequestInput && input.body !== null && !hasInitBody) {
      return innerFetch(input, init);
    }

    const signal = init?.signal ?? (isRequestInput ? input.signal : undefined);

    let totalWaitMs = 0;

    for (let attempt = 0; ; attempt++) {
      const response = await innerFetch(input, init);

      if (attempt >= MAX_RETRIES) {
        return response;
      }

      const retryAfterMs = await getRetryAfterMs(response, requestUrl);

      if (retryAfterMs === null) {
        return response;
      }

      const waitMs =
        Math.max(MIN_WAIT_MS, Math.ceil(retryAfterMs)) +
        Math.floor(Math.random() * MAX_JITTER_MS);

      if (totalWaitMs + waitMs > MAX_TOTAL_WAIT_MS) {
        return response;
      }

      try {
        await response.body?.cancel();
      } catch {
        // The body is discarded either way
      }

      totalWaitMs += waitMs;
      await sleep(waitMs, signal);
    }
  };

  fetchWithRateLimitRetry[FETCH_WITHOUT_RETRY_KEY] = innerFetch;

  globalThis.fetch = fetchWithRateLimitRetry;
})();
`;
