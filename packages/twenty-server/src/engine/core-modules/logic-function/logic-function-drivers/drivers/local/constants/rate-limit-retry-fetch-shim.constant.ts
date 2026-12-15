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
// Only requests to the public API origin (TWENTY_API_URL) are touched. A
// GraphQL response is resent only when every error is a RATE_LIMITED refusal
// and no root field returned data, so a multi-field mutation whose first field
// already ran is never sent twice. Requests whose body is a stream cannot be
// replayed and are never retried.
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

  const innerFetch = globalThis.fetch;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

    let text;

    try {
      text = await response.clone().text();
    } catch {
      return null;
    }

    if (!text.includes('RATE_LIMITED')) {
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

  globalThis.fetch = async (input, init) => {
    const requestUrl = parseUrl(input);

    if (
      requestUrl === null ||
      requestUrl.origin !== publicOrigin ||
      isStreamBody(init?.body)
    ) {
      return innerFetch(input, init);
    }

    const isRequestInput = typeof Request === 'function' && input instanceof Request;
    const send = () => innerFetch(isRequestInput ? input.clone() : input, init);

    let totalWaitMs = 0;

    for (let attempt = 0; ; attempt++) {
      const response = await send();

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
      await sleep(waitMs);
    }
  };
})();
`;
