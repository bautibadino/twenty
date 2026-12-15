import {
  isNonEmptyArray,
  isNumber,
  isString,
  isUndefined,
} from '@sniptt/guards';
import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';

import { asRecord } from 'src/logic-functions/utils/as-record.util';

const MAX_ATTEMPTS = 8;
const MAX_TOTAL_WAIT_MS = 120_000;
const MAX_RETRY_AFTER_MS = 60_000;

// The local logic-function runner wraps fetch with its own short rate-limit
// retry. This helper keeps its own budget, so it asks for the unwrapped fetch
// when the runner offers one; otherwise the two layers would multiply each
// other's attempts and waits.
const FETCH_WITHOUT_RATE_LIMIT_RETRY_KEY = Symbol.for(
  'twenty.logicFunction.fetchWithoutRateLimitRetry',
);

const getFetchWithoutPlatformRetry = (): typeof fetch => {
  const platformFetch = globalThis.fetch as typeof fetch &
    Record<symbol, unknown>;
  const unwrappedFetch = platformFetch[FETCH_WITHOUT_RATE_LIMIT_RETRY_KEY];

  return typeof unwrappedFetch === 'function'
    ? (unwrappedFetch as typeof fetch)
    : platformFetch;
};

const parseRetryAfterHeaderMs = (retryAfter: string | null): number => {
  if (!isString(retryAfter)) {
    return 0;
  }

  if (Number.isFinite(Number(retryAfter))) {
    return Math.max(0, Number(retryAfter) * 1_000);
  }

  const delayMs = Date.parse(retryAfter) - Date.now();

  return Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
};

const getRateLimitDelayMs = async (
  response: Response,
): Promise<number | undefined> => {
  const retryAfter = response.headers.get('retry-after');
  const headerDelayMs = parseRetryAfterHeaderMs(retryAfter);

  try {
    const body = asRecord(await response.clone().json());
    const errors = body?.errors;
    const data = asRecord(body?.data);

    if (
      isNonEmptyArray(errors) &&
      Object.values(data ?? {}).every((value) => value === null) &&
      errors.every(
        (error) =>
          asRecord(asRecord(error)?.extensions)?.code === 'RATE_LIMITED',
      )
    ) {
      return Math.max(
        0,
        ...errors.map((error) => {
          const delayMs = asRecord(asRecord(error)?.extensions)?.retryAfterMs;
          return isNumber(delayMs) && Number.isFinite(delayMs) ? delayMs : 0;
        }),
      );
    }
  } catch {}

  return response.status === 429 ? headerDelayMs : undefined;
};

export const createFetchWithRateLimitRetry = (): typeof fetch => {
  let totalWaitMs = 0;

  return async (input, options) => {
    const baseFetch = getFetchWithoutPlatformRetry();

    for (let attempt = 1; ; attempt += 1) {
      const response = await baseFetch(input, options);
      const retryAfterMs = await getRateLimitDelayMs(response);

      if (isUndefined(retryAfterMs) || options?.signal?.aborted) {
        return response;
      }

      const delayMs =
        Math.max(
          Math.min(2_000 * 2 ** (attempt - 1), 30_000),
          Math.min(retryAfterMs, MAX_RETRY_AFTER_MS),
        ) +
        Math.random() * 1_000;

      await response.body?.cancel();

      if (
        attempt >= MAX_ATTEMPTS ||
        totalWaitMs + delayMs > MAX_TOTAL_WAIT_MS
      ) {
        throw new RetryableLogicFunctionError(
          '[fathom] Twenty API rate limit retry budget exhausted',
        );
      }

      totalWaitMs += delayMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  };
};
