# Remote Connect: generic OAuth callback relay

A Cloudflare Worker with a Home Assistant-inspired completion page for Unfolded Circle integrations.
It receives an OAuth authorization-code callback at a public HTTPS address, then lets the user enter their
Remote/integration host address and click **Connect to Remote**. The browser carries a one-time ticket to a
local listener; the integration redeems the actual authorization response over HTTPS.

This is a standalone deployable component. The temporary listener is **not implemented in ucapi-framework
yet**. This relay is a separate, provider-independent project. Its exact framework contract
is in [the listener spec](docs/oauth-listener-spec.md).

The displayed integration name comes from the session’s `integration_name` field; it is never tied to a provider.
If the name is missing, null, empty or whitespace-only, the relay and browser both use **Your integration**.
The browser inserts labels as plain text, so names cannot inject markup.

The visual style uses a blue application bar, white settings card, familiar form controls and responsive
layout, with automatic dark mode. It is an independent community tool, not a Home Assistant-branded site.

## Hosting and custom domains on the Free plan

**Yes: you can buy your own domain and use it here without upgrading Cloudflare hosting.** Register the domain
with Cloudflare Registrar or another registrar, add it to Cloudflare on the Free plan, and use a subdomain
such as `connect.yourdomain.com`. Cloudflare's Worker Custom Domain setup creates the DNS record and certificate.
Domain registration and renewal are separate costs; premium certificates, a paid Worker plan, a Tunnel, and a
publicly exposed Remote are not required for this design.

As checked on December 14, 2026:

| Component | Free plan fit |
| --- | --- |
| Worker HTTP requests | 100,000 per day across the account's Workers; other Workers share the allowance |
| Durable Objects | SQLite-backed Durable Objects are supported on Workers Free |
| Session storage | One small, short-lived SQLite-backed Durable Object per authorization attempt |
| HTTPS | Cloudflare supplies managed certificates for Worker Custom Domains; Universal SSL is also available on Free |
| Domain name | Registration/renewal costs are paid separately to the registrar |

The relay deliberately uses `new_sqlite_classes`, not a legacy KV-backed Durable Object namespace. In addition
to Worker limits, Durable Objects have their own free compute/storage/operation limits. A flow makes several
Worker and Durable Object requests, so the request allowance is **not** 100,000 authorizations per day. Free
quotas can be exhausted by traffic or abuse; requests then fail until limits reset. Keeping the Worker on
Free does not automatically upgrade it to paid hosting.

Cloudflare documentation:

- [Worker pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Worker limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Durable Objects Free plan and pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Worker Custom Domains and managed certificates](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
- [Universal SSL availability](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/)

## Deploy to your existing Cloudflare account

Requires Node.js 22 or newer and npm. Run these commands from the repository root:

```sh
npm ci
npm run check
npm test
npx wrangler login
npm run deploy
```

Select your existing account when prompted. No client secret, API key, KV namespace, R2 bucket, database ID,
paid subscription or application environment variable is needed. The committed Wrangler configuration creates
and binds the SQLite-backed `OAuthSession` Durable Object and includes the static page assets.

Wrangler prints a URL like `https://uc-oauth-relay.<your-workers-subdomain>.workers.dev`.
You can deploy this under your existing account without changing your other workers.

Visit the printed URL. With no authorization attached, it explains that the user should start from integration
setup. `/health` should return `{"status":"ok","protocol_version":1}`. This confirms the HTTP endpoint only; completing the flow requires the proposed framework listener.

### Add your own domain

1. Register a domain, either with Cloudflare Registrar or another registrar.
2. If registered elsewhere, add the domain to Cloudflare, choose its **Free** website plan, and change the
   registrar's nameservers to the ones Cloudflare supplies. Wait for the zone to become active. Preserve any
   existing DNS/mail records during this change.
3. In Cloudflare, open **Workers & Pages → uc-oauth-relay → Settings → Domains & Routes → Add → Custom Domain**.
4. Enter a first-level subdomain such as `connect.yourdomain.com`. Use a hostname with no conflicting existing
   CNAME record. Cloudflare creates the DNS record and provisions HTTPS.
5. Wait until the custom domain and certificate are active. Visit `https://connect.yourdomain.com/health`.
6. Use `https://connect.yourdomain.com` as the framework's relay origin, and register this exact provider callback:

   ```text
   https://connect.yourdomain.com/oauth/callback
   ```

Use the same origin for registration, provider callback and redemption throughout a setup session. A
`workers.dev` callback and a custom-domain callback are distinct redirect URIs to the OAuth provider. Switching
requires updating the provider application's registered Redirect URI and starting a new setup session.

You can alternatively manage the Custom Domain through Wrangler. Add a real domain you own to
`wrangler.jsonc`, then redeploy:

```json
"routes": [{ "pattern": "connect.yourdomain.com", "custom_domain": true }]
```

Keep `workers_dev: true` for testing if desired. Once integrations use the custom domain, you can set it to
`false` to make the custom domain the only public Worker endpoint. Do not put a Cloudflare Access login or
browser challenge in front of the relay's machine API routes: the integration must reach them directly.

## What happens during a connection

```text
Integration begins setup and registers a state/proof challenge over HTTPS
    → User signs in with provider
    → Provider redirects browser to https://connect.example.com/oauth/callback
    → Relay stores code/error for at most 10 minutes
    → Completion page asks for Remote address
    → Browser navigates to the integration's temporary LAN listener with ticket + state
    → Integration redeems ticket over HTTPS using its private proof
    → Integration exchanges code directly with provider and finishes setup
```

The worker never connects to the LAN, requests provider tokens, handles refresh tokens, or receives an
application Client Secret. There is no provider-specific configuration. A provider must support a registered
HTTPS authorization-code redirect delivered by GET; other OAuth response modes are outside version 1.

The local URL contains only a ticket and state. Knowing both is insufficient to redeem the code without the
integration's private proof. The relay temporarily processes and stores the authorization code itself; this
is not a zero-trust or storage-free service. Application request logging and observability are disabled by
default. Do not enable URL/body logging, analytics scripts, or third-party page assets on callback routes.

The page shows the final callback destination before the user clicks. The listener port and scheme come from
the session, so users can enter the normal configurator address without knowing the temporary callback port.
If the integration runs externally, users must enter that host's address instead. The page stores only an
optional address preference in browser local storage, never tokens, codes or the private redemption proof.

## Protocol and integration boundary

| Endpoint | Caller/purpose |
| --- | --- |
| `GET /` | Intro page when opened without a setup session |
| `GET /oauth/callback?code=...&state=...` | Provider authorization response; creates one ticket and redirects to completion page |
| `GET /complete#ticket=...&state=...` | Browser page; the fragment is not sent to Cloudflare in the page request |
| `POST /v1/sessions` | Framework registers state, SHA-256 proof challenge, integration name and actual listener port |
| `POST /v1/sessions/info` | Page reads non-secret metadata using ticket/state |
| `POST /v1/sessions/redeem` | Framework proves ownership and atomically consumes the code/error |
| `POST /v1/sessions/cancel` | Framework cancels using its private proof |
| `GET /health` | Basic endpoint availability and protocol version |

The wire formats and Python API proposal are in [the framework spec](docs/oauth-listener-spec.md).
Calls use JSON with an 8 KiB body limit. Sessions expire after 600 seconds and alarms remove abandoned data.
Redeeming or cancelling removes the record immediately. There is no token refresh endpoint and no CORS-enabled
browser API to the Remote. A top-level browser navigation performs the local handoff.

The caller must generate independent, cryptographically random 32-byte state and redemption secret values,
encoded as 43-character unpadded base64url strings. The redemption challenge is unpadded base64url of the SHA-256
digest of the ASCII-encoded redemption secret. A reused state cannot replace an existing session. Duplicate
callbacks cannot replace its code. Only one concurrent redemption succeeds. Expiry/replay returns `410`.

Use this component after implementing the listener contract, not by replacing a provider
`redirect_uri` alone. A manual callback-copy flow that does not register sessions will correctly be
rejected by this relay.

## Local preview and verification

```sh
npm ci
npm run dev
```

In another terminal, run `node test/runtime-smoke.mjs` to exercise the actual local Durable Object runtime.
Pass the printed origin as an argument if it is not `http://127.0.0.1:18765`; for example,
`node test/runtime-smoke.mjs http://localhost:8787`.

Open the URL Wrangler prints. It runs both the page and a local Durable Object simulation; the root page is
an intentional no-session introduction. A full local test must first register a session and deliver a mock
provider callback, following the protocol in the spec. Real provider authorization still needs the deployed
HTTPS origin registered in the provider's application.

```sh
npm run check
npm test
npx wrangler deploy --dry-run --outdir /tmp/uc-oauth-relay-build
```

The automated tests check callback routing, proof validation, one-time/concurrent redemption, expiry,
cancellation, denial, replay, body/metadata validation, destination construction and response headers. They use
an in-memory Durable Object harness; Wrangler local smoke checks exercise the actual runtime separately.
End-to-end sign-in still requires deployment, a registered provider application, the implemented framework
listener and browser access to that listener.

## Screenshots

[Desktop](docs/previews/desktop.png) · [Mobile](docs/previews/mobile.png) · [Dark mode](docs/previews/dark.png)

These previews use the generic **Your integration** label. Real setup sessions display the integration name supplied by their caller.
