# Status UI

Custom Next.js interface for `status.krisyotam.com`. Gatus remains the monitoring
engine and source of truth; the UI reads its public v1 endpoints for current
health, 30-day uptime, and incident history.

## Local development

Use Node 24.11.1 or newer with OpenSSL support for `X25519MLKEM768`.

```bash
npm install
npm run dev
```

The app runs at `http://localhost:3000` and defaults to the public Gatus API.
Set `GATUS_URL=http://127.0.0.1:8091` to use a local Gatus process.
Plain HTTP is accepted only in development for `localhost`, `127.0.0.1`, or `::1`.

## Verification

```bash
npm test
npm run lint
npm run build
```

## Production

This repository contains only the Next.js interface. Gatus is not vendored here;
run it independently from the current upstream image or release, then provide its
base URL through `GATUS_URL`.

```bash
docker pull twinproduction/gatus:latest
docker build -t status-ui .
docker run --rm -p 8092:8092 \
  -e PORT=8092 \
  -e GATUS_URL=https://gatus.example.com \
  status-ui
```

Point the `status.krisyotam.com` reverse proxy at the Next.js UI on port 8092.
Replace the example Gatus hostname with its actual HTTPS origin. All HTTPS Gatus
requests require TLS 1.3 and exclusively `X25519MLKEM768` hybrid key exchange,
including redirect targets. Certificate chain and hostname verification remain
enabled. Redirects to plaintext are rejected after any HTTPS hop. Unsupported
runtimes and incompatible peers fail without a classical retry; the existing
unknown-data UI remains, with a fixed, URL-free server diagnostic. Enable a
compatible Gatus TLS terminator before rolling out this client policy. The
30-second Next fetch cache and 4.5-second request signal remain in use.

Hybrid key exchange does not make certificate authentication post-quantum.
Ingress policy, Gatus monitoring probes, public certificate/root inventory and
issuer upgrades require separate operator work. Plan ML-DSA/SLH-DSA certificates
and artifact signatures only where issuers and consumers support them, or
RSA-3072+/P-384/P-521 as interim classical choices. No credentials, trust roots,
certificates, signatures or deployments are changed here.

The preserved Gatus fork and deployment configuration live separately at
[`krisyotam/gatus`](https://github.com/krisyotam/gatus), tracking
[`TwiN/gatus`](https://github.com/TwiN/gatus) as upstream.

The live-service matrix currently models three Stargate machines: `us-central-1`
and `us-central-2` are non-inference servers, while `us-central-3` is dedicated
to local-model inference. The topology lives in `lib/stargate.ts`, keeping the
placeholder telemetry separate so a live adapter can replace it without changing
the board UI.
