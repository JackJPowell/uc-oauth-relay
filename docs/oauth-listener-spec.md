# Opt-in OAuth callback listener for ucapi-framework

Status: proposed framework feature. This document specifies the listener; it does not implement it.
The matching, deployable Cloudflare relay is in [this standalone repository](../README.md).
Protocol version: **1**.

## Goal

Let an integration finish a provider's browser-based OAuth authorization without asking the user to copy
codes or tokens. A public HTTPS relay receives the provider callback, asks for the Remote address, and
navigates the browser to a temporary listener running with the integration.

Application Client IDs, Client Secrets, OAuth PKCE verifiers, access tokens and refresh tokens remain with
the integration. The relay temporarily stores only the provider authorization code or error and enough
metadata to forward a one-time ticket. The framework handles delivery and session lifecycle; each integration
owns its provider-specific authorization URL, token exchange, refresh logic and persistent configuration.

The listener runs on the **integration host**. That is the Remote for installed integrations, or the external
computer/container host when the integration runs elsewhere. The Remote's existing configurator is not assumed
to provide any callback route. The user must be able to reach the integration listener from their browser.

## User flow

1. The integration asks the framework to begin an OAuth callback session during setup.
2. The framework opens a temporary listener and registers a 10-minute session with the relay over HTTPS.
3. The integration builds the provider authorization URL using the returned `redirect_uri` and `state`, and
   shows an authorization link in its existing setup form. The provider must accept and have this exact HTTPS
   redirect URI registered on the user's developer application.
4. The user signs in on the provider website and grants access. The browser returns to the relay's
   `/oauth/callback` endpoint with `code` and `state`, or `error` and `state`.
5. The relay stores the response and redirects to its completion page with a ticket in the URL fragment.
   The page shows the integration name, asks for the Remote/integration host address, and provides a button.
6. On click, the **browser** navigates to `http://<host>:<listener-port>/oauth/callback?ticket=...&state=...`.
   Neither the provider nor Cloudflare connects to a private LAN address.
7. The framework validates its pending state and redeems the ticket from its configured relay over HTTPS,
   using a private proof that was never sent to the provider or through the local HTTP URL.
8. The framework resolves the session, displays a completion page and stops listening when no sessions remain.
   The integration exchanges the code directly with its provider, validates API access, persists its credentials
   and tokens, and completes setup through the normal framework path.

"Sign-in received" and "integration setup complete" are separate states: receipt of a callback must not be
presented as successful token exchange or successful device configuration.

## Explicit opt-in and proposed API

No listener socket, relay request, task, or additional dependency is created by default. Integrations that do
not opt in keep their current behavior. Enabling the option alone does not start a server; `begin()` does.

```python
from ucapi_framework import BaseIntegrationDriver, OAuthCallbackOptions

# Proposed API, not available in the currently installed framework.
driver = BaseIntegrationDriver(
    device_class=Device,
    entity_classes=[create_entities],
    oauth_callbacks=OAuthCallbackOptions(
        relay_url="https://connect.example.com",
        bind_host="0.0.0.0",
        port=0,
        timeout=600,
    ),
)

session = await driver.oauth.begin(integration_name="Your integration")
authorization_url = provider.authorize_url(
    redirect_uri=session.redirect_uri,
    state=session.state,
    # Include provider PKCE parameters here when supported/required.
)
# Return an ordinary setup form containing authorization_url. Do not block the
# setup request waiting for a browser to complete authorization.
```

| Object/member | Contract |
| --- | --- |
| `OAuthCallbackOptions` | Explicit listener configuration; absent/`None` means disabled |
| `relay_url` | Required, fixed HTTPS origin, without credentials, path, query or fragment |
| `bind_host` | Defaults to the integration interface; wildcard binding is necessary for LAN browsers |
| `port` | Default `0`: OS assigns an available permitted port. The actual bound port is sent to the relay; ports 8000–9200 (inclusive) and 13333 are prohibited |
| `timeout` | Default 600 seconds, configurable downwards; must not exceed the relay's 600-second lifetime |
| `await driver.oauth.begin(integration_name=...)` | Bind, register and return an `OAuthCallbackSession`; reject disabled/outside-setup calls |
| `session.state` | 32 cryptographically random bytes, base64url without padding: exactly 43 characters |
| `session.redirect_uri` | Exact configured relay origin plus `/oauth/callback`, never the local listener address |
| `session.expires_at` | Effective session expiry, in UTC |
| `session.status` | `pending`, `received`, `denied`, `expired`, `cancelled`, or `failed` |
| `session.result` | Nonblocking `OAuthCallbackResult | None`; contains a code or provider error after validation |
| `await session.wait()` | Optional awaitable for a background task; never block a setup request handler |
| `await session.cancel()` | Stop this session and make a best-effort authenticated cancellation request to the relay |
| `await driver.oauth.close()` | Idempotent shutdown; cancel all sessions and close owned resources |

`OAuthCallbackResult` contains `state`, `code: str | None`, and `error: str | None`, with exactly one of code/error
set. Code and proof fields must be excluded from `repr()` and logs. Results are memory-only, delivered once to
the integration, and cleared when setup completes or aborts. A session future/result represents the same
completion; polling `result` must not independently consume a second provider code.

Errors should distinguish disabled/outside-setup use, bind failure, relay unavailable, expiry, user denial,
malformed response, and redemption failure. Error messages must not include callback URLs, codes, proofs,
Client Secrets or tokens.

### Simple setup-flow integration

The existing setup forms remain usable. A setup flow can store its session on the flow instance, present the
link, and offer a Continue button. On submission it reads `session.result`; if still pending, it redisplays the
waiting screen. On receipt it performs its provider token exchange. The callback listener resolves the session
in the background regardless of whether the user has pressed Continue.

A small `BaseSetupFlow` helper may wrap that pattern, but automatic mutation of arbitrary flow steps is not
required for version 1. Developers should not need to build an HTTP server or implement the relay protocol.

## Listener behavior

- Share one listener within a driver process, with separate state-bound pending sessions. Use the actual bound
  ephemeral port in registration so different integration processes do not fight over a fixed port.
  Ports 8000–9200 (inclusive) and 13333 must not be used for bound or advertised listener ports. Reject
  prohibited explicit ports; if OS assignment selects a prohibited port, close the socket and retry before
  registering the session. The relay rejects prohibited callback ports.
- `GET /oauth/callback` is the only callback route. Accept exactly one `state` and one `ticket`, each exactly
  43 base64url characters. Reject oversized URLs, repeated parameters, unknown/expired/cancelled states and
  callbacks for a session owned by another setup flow. No arbitrary remote URL or relay URL is accepted here.
- Atomically move a pending session into redemption. Concurrent/repeated callbacks for the same flow share the
  in-flight result or return an already-handled message; they never redeem or exchange the code twice.
- The browser request is a top-level navigation, not a cross-origin JavaScript fetch. Do not add permissive
  CORS headers or require the public page to call private-network endpoints using AJAX.
- Validate the request's Host against the expected listener port and acceptable local hostnames/addresses;
  never use an attacker-supplied Host to choose the relay or token endpoint.
- Redeem only against the fixed configured HTTPS relay origin, without following redirects. Verify that the
  returned state exactly matches the pending state and exactly one expected result field is present.
- Time out outbound relay calls, cap response sizes, and require JSON. Use normal TLS certificate validation.
- If redemption succeeds, resolve the session and return a minimal, noncacheable HTML page telling the user to
  return to integration setup. If the provider denied access, clearly report that. Token exchange success
  remains the integration's responsibility.
- Close the listener after the callback response has been flushed and all sessions are terminal. Also close
  on timeout, setup completion/abort, replacement setup, cancellation and driver shutdown. Cancellation during
  bind or registration must still release sockets/tasks/sessions. Framework startup and reconnect of configured
  devices must never start the listener.
- Framework-owned `aiohttp.ClientSession` resources close independently of integration device sessions. A
  process restart discards pending authorizations; users start setup again. Persisted provider tokens are
  unrelated and remain available to the integration.

A nonblocking completion page may say "Sign-in received. Return to integration setup to continue." If redemption
is still in progress, the framework can briefly await it within a bounded response timeout or show a local
pending page. It must not declare success before validating the redeemed result.

## Relay protocol: exact wire format

All relay operations use HTTPS and `Cache-Control: no-store`. No cross-origin browser API is required.
The provider-facing redirect URI is always `https://<relay-host>/oauth/callback`.

### Register before opening the provider link

Generate independent 32-byte random `state` and `redemption_secret` values. Encode both as unpadded base64url.
Calculate `redemption_challenge = BASE64URL(SHA256(ASCII(redemption_secret)))`. This proof is separate from
OAuth PKCE; the integration must still implement PKCE separately when its provider requires it.

```http
POST /v1/sessions
Content-Type: application/json

{
  "state": "<43-character-state>",
  "redemption_challenge": "<43-character-SHA256-challenge>",
  "integration_name": "Your integration",
  "callback_port": 41327,
  "callback_scheme": "http"
}
```

Response `201`:

```json
{
  "state": "<same-state>",
  "expires_at": 1797279000000,
  "redirect_uri": "https://connect.example.com/oauth/callback",
  "protocol_version": 1
}
```

`expires_at` is Unix **milliseconds**, not seconds. Validate `protocol_version`, echoed state, expiry and exact
expected redirect URI. Keep the private redemption secret in framework memory only. On registration failure,
close the unused listener. A duplicate state returns `409`; generate a fresh session rather than overwriting it.

### Receive locally and redeem

The public page forwards only `ticket` and `state` to the listener. The framework sends:

```http
POST /v1/sessions/redeem
Content-Type: application/json

{
  "state": "<same-state>",
  "ticket": "<ticket-from-browser>",
  "redemption_secret": "<private-secret-held-by-framework>"
}
```

Response `200` is either `{"state":"...","code":"..."}` or `{"state":"...","error":"access_denied"}`.
The relay atomically consumes and deletes its stored payload, ticket and challenge. Concurrent redeemers cannot
both succeed. Wrong proof/ticket returns `403` without consuming the grant. Missing, consumed or expired sessions
return `410`. An OAuth denial is a successful delivery of an error, not a successful authorization.

The proof is never sent through local HTTP, the public page or the provider. Observing the local callback URL
alone is insufficient to redeem the authorization code. This does not make the local connection encrypted;
it reduces the sensitive data sent through it.

A lost network response after successful redemption cannot safely be retried as a fresh authorization. Version 1
returns `410` on subsequent redemption. Fail the setup with a clear restart instruction; do not exchange a
possibly reused code. The framework's in-flight result sharing avoids unnecessary local duplicates.

### Cancel

`POST /v1/sessions/cancel` with `state` and `redemption_secret` returns `200 {"cancelled":true}` and deletes the
pending session. `410` already absent is an acceptable cancellation outcome. Local cleanup must not depend on
successful cloud cancellation; relay alarms remove abandoned records at expiry.

`POST /v1/sessions/info` with `state` and `ticket` is for the completion page only. It returns the integration
name, callback scheme/port, expiry and denial flag, never the code or proof. `GET /health` returns protocol
version and basic availability without credentials.

## Provider responsibilities and limits

The integration supplies its provider endpoints, scopes, application credentials and optional OAuth PKCE.
The optional `integration_name` is a display label, not a provider identifier. Missing, null or blank labels
use **Your integration** on both the relay and browser. The framework may use the same default in `begin()`;
it must not substitute a specific provider name. Labels are inserted into the page as plain text. It
constructs the authorization URL and handles token exchange/refresh itself. The relay is provider-agnostic and
has no token proxy or refresh endpoint. Users register their own provider application credentials locally, or an
integration can use another credential model appropriate to its provider.

This version supports OAuth authorization-code callbacks delivered as query parameters with HTTP GET. It does
not support `response_mode=form_post`, fragment/implicit-flow tokens, device-code grants, token refresh, or a
provider which refuses the registered public callback address. Existing provider-specific token brokers are separate from this relay.

The integration host must expose the listener port to the user's LAN browser. Direct installation on a Remote
requires verification that its integration packaging/network rules permit that port. Docker on Linux can use
host networking; bridge networking needs an explicit port mapping and an advertised port matching that mapping.
For a mapped/container setup, allow an explicit fixed `port` and optional `advertised_port`, with documented
validation; never assume the container's ephemeral port is reachable from the browser.

## Acceptance tests for the framework implementation

1. No socket/network/task creation unless explicitly opted in and requested during setup.
2. Start/finish/cancel/timeout/shutdown release all resources, including partial-start failures.
3. Two integration processes can use ephemeral ports without collisions; two flows within one driver route to
   their own session. A callback to the wrong integration/state cannot consume any grant.
4. Invalid/duplicate fields, missing state, wrong ticket, wrong proof, oversized inputs and HTTP-method errors
   cannot resolve a session. Unrecognized Host/relay destinations cannot trigger outbound requests.
5. Exactly one result for concurrent callbacks, with no duplicate provider exchange. Replayed and expired
   tickets fail cleanly. Provider denial reaches the correct setup flow.
6. Client Secret, OAuth PKCE verifier, private redemption proof and provider tokens never appear in browser
   callback URLs, UI errors, request/access logs, configuration backups of pending sessions or object reprs.
7. Localhost works only when the browser and listener share a host. Validate the real LAN/browser deployment,
   including Remote packaging, supported desktop/mobile browsers, and any browser local-network prompts.
8. Exercise the deployed relay with a real registered provider application, including initial authorization,
   cancellation, timeout, revoked consent and subsequent refresh by the integration. Local mocks alone are
   not sufficient evidence of provider acceptance.

## Reference implementation and sources

- Matching relay implementation: [worker.js](../src/worker.js).
- Deployment, custom domain and Free plan instructions: [relay README](../README.md).
- Home Assistant's OAuth callback receiver: [OAuth2AuthorizeCallbackView](https://github.com/home-assistant/core/blob/dev/homeassistant/helpers/config_entry_oauth2_flow.py).
- Home Assistant OAuth setup support: [OAuth configuration](https://developers.home-assistant.io/docs/config_entries_config_flow_handler/).
- OAuth native-app redirect guidance: [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252#section-7.3).
