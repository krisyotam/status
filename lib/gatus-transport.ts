import 'server-only';
import { createSecureContext } from 'node:tls';
import { Agent } from 'undici';

const tlsOptions = {
  minVersion: 'TLSv1.3' as const,
  maxVersion: 'TLSv1.3' as const,
  ecdhCurve: 'X25519MLKEM768',
  rejectUnauthorized: true,
};
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
let agent: Agent | undefined;

export class GatusTransportError extends Error {
  constructor(readonly code: 'url-policy' | 'runtime-policy' | 'redirect-policy') {
    super(`Gatus transport policy: ${code}`);
    this.name = 'GatusTransportError';
  }
}

function validateUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new GatusTransportError('url-policy');
  }
  if (url.protocol === 'https:') return url;
  if (
    process.env.NODE_ENV === 'development' &&
    url.protocol === 'http:' &&
    loopbackHosts.has(url.hostname)
  ) return url;
  throw new GatusTransportError('url-policy');
}

function dispatcher(): Agent {
  if (!agent) {
    try {
      // Version strings alone do not establish the linked OpenSSL capability.
      createSecureContext(tlsOptions);
      agent = new Agent({ connect: { ...tlsOptions, timeout: 4_500 } });
    } catch {
      throw new GatusTransportError('runtime-policy');
    }
  }
  return agent;
}

export async function fetchGatus(urlString: string): Promise<Response> {
  let url = validateUrl(urlString);
  const signal = AbortSignal.timeout(4_500);
  let usedHttps = url.protocol === 'https:';

  for (let redirects = 0; ; redirects++) {
    // Keep Next's patched fetch and string input so its 30-second data cache
    // and background revalidation retain the scoped dispatcher.
    const init: RequestInit & { dispatcher: Agent; next: { revalidate: number } } = {
      dispatcher: dispatcher(),
      next: { revalidate: 30 },
      signal,
      redirect: 'manual',
    };
    const response = await fetch(url.href, init);
    const location = response.headers.get('location');
    if (!redirectStatuses.has(response.status) || location === null) return response;

    await response.body?.cancel();
    if (redirects === 20) throw new GatusTransportError('redirect-policy');
    let target: URL;
    try {
      target = validateUrl(new URL(location, url));
    } catch {
      throw new GatusTransportError('redirect-policy');
    }
    // A development loopback origin may upgrade to HTTPS, but no chain may
    // return to plaintext after an HTTPS hop. Check before making a request.
    if (usedHttps && target.protocol !== 'https:') {
      throw new GatusTransportError('redirect-policy');
    }
    usedHttps ||= target.protocol === 'https:';
    url = target;
  }
}
