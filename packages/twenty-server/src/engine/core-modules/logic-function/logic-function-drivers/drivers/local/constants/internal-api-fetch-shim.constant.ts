// CommonJS source injected at the top of the local logic-function runner.
//
// Logic functions reach the Twenty API through the public TWENTY_API_URL. When
// the server is behind a proxy/CDN/tunnel, every call from a function hairpins
// out to the public edge and back (new TCP+TLS handshake per call, because each
// execution is a fresh process). When TWENTY_INTERNAL_API_URL is injected, this
// shim routes only the requests aimed at the public API origin to the internal
// address and sends the public origin as X-Forwarded-Proto / X-Forwarded-Host.
// The Host header itself cannot be preserved: fetch (undici) ignores a
// user-supplied Host, so the server sees the internal host. That is fine for
// API calls because the workspace comes from the bearer token, not from Host
// (Host only feeds base-URL building in OAuth/MCP/OpenAPI discovery responses).
// TWENTY_API_URL itself is left untouched (functions still build public URLs
// from it). Any other origin is passed through unchanged.
export const INTERNAL_API_FETCH_SHIM_SOURCE = `
(() => {
  const internalApiUrl = process.env.TWENTY_INTERNAL_API_URL;
  const publicApiUrl = process.env.TWENTY_API_URL;

  if (!internalApiUrl || !publicApiUrl || typeof globalThis.fetch !== 'function') {
    return;
  }

  let publicOrigin;
  let internalBase;

  try {
    publicOrigin = new URL(publicApiUrl).origin;
    internalBase = new URL(internalApiUrl);
  } catch {
    return;
  }

  if (internalBase.origin === publicOrigin) {
    return;
  }

  const nativeFetch = globalThis.fetch;

  globalThis.fetch = (input, init) => {
    let requestUrl;

    try {
      requestUrl = new URL(
        typeof input === 'string' || input instanceof URL ? input : input.url,
      );
    } catch {
      return nativeFetch(input, init);
    }

    if (requestUrl.origin !== publicOrigin) {
      return nativeFetch(input, init);
    }

    const target = new URL(
      requestUrl.pathname + requestUrl.search,
      internalBase.origin,
    );
    const headers = new Headers(
      init?.headers ?? (typeof input === 'object' && 'headers' in input ? input.headers : undefined),
    );

    headers.set('x-forwarded-proto', requestUrl.protocol.slice(0, -1));
    headers.set('x-forwarded-host', requestUrl.host);

    const rewrittenInput =
      typeof input === 'string' || input instanceof URL
        ? target.href
        : new Request(target.href, input);

    return nativeFetch(rewrittenInput, { ...init, headers });
  };
})();
`;
