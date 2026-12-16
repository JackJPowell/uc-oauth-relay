# Opt-in OAuth callback listener for ucapi-framework

Status: proposed framework feature. This document specifies the listener; it does not implement it.
The matching, deployable Cloudflare relay is in [this standalone repository](../README.md).
Protocol version: **1**.

Default relay origin: **https://connect.unfurled.link**.
Default registered provider redirect URI: **https://connect.unfurled.link/oauth/callback**.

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

1. The integration opts in by providing `OAuthCallbackOptions`, with all fields optional.
2. When setup starts, the framework automatically opens a temporary listener on `0.0.0.0:10999` and registers
   a 10-minute session with the relay over HTTPS before invoking the first setup step.
3. The integration builds the provider authorization URL using its setup session's `redirect_uri` and `state`, and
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
8. The framework resolves the session, displays a completion page and stops listening after flushing the response.
   The integration exchanges the code directly with its provider, validates API access, persists its credentials
   and tokens, and completes setup through the normal framework path.

"Sign-in received" and "integration setup complete" are separate states: receipt of a callback must not be
presented as successful token exchange or successful device configuration.

## Explicit opt-in and proposed API

No listener socket, relay request, or background task is created unless options are supplied and a setup flow
is active. Integrations that do not opt in keep their current behavior. `OAuthCallbackOptions()` enables the
feature with defaults; merely constructing the driver does not start a server. Setup entry and exit own the
listener and relay session automatically. Integrations do not call `begin()`, `cancel()`, or `close()`.

```python
from ucapi_framework import BaseIntegrationDriver, OAuthCallbackOptions

# Proposed API, not available in the currently installed framework.
driver = BaseIntegrationDriver(
    device_class=Device,
    entity_classes=[create_entities],
    oauth_callbacks=OAuthCallbackOptions(
        integration_name="Your integration",  # Optional display label; all fields have defaults.
    ),
)

# Inside an existing setup step; the framework has already bound and registered.
session = self.oauth_session  # Framework-owned BaseSetupFlow property.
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
| `relay_url` | Default `"https://connect.unfurled.link"`; fixed HTTPS origin without credentials, path, query or fragment |
| `bind_host` | Default `"0.0.0.0"`; binds all IPv4 interfaces so LAN browsers can connect. May be overridden for a particular interface or IPv6 deployment |
| `port` | Default `10999`; fixed listener port. Explicit `0` requests an OS-assigned permitted port. Ports 8000–9200 (inclusive) and 13333 are prohibited |
| `advertised_port` | Default `None`: register the actual bound port. Override with the externally mapped port for container/NAT deployments; same permitted-port validation as `port`, except `0` is invalid |
| `timeout` | Default 600 seconds; positive duration configurable downwards, at most the relay's 600-second lifetime |
| `integration_name` | Default `"Your integration"`; optional display label included in relay registration. Null/blank uses the default; maximum 80 characters, no control characters |
| `flow.oauth_session` | Framework-owned `OAuthCallbackSession`, ready before the first setup step when opted in; `None` when disabled. Stable across form submissions in the same setup attempt |
| `session.state` | 32 cryptographically random bytes, base64url without padding: exactly 43 characters |
| `session.redirect_uri` | Exact configured relay origin plus `/oauth/callback`, never the local listener address |
| `session.expires_at` | Effective session expiry, in UTC |
| `session.status` | `pending`, `received`, `denied`, `expired`, `cancelled`, or `failed` |
| `session.result` | Nonblocking `OAuthCallbackResult | None`; contains a code or provider error after validation |
| `await session.wait()` | Optional awaitable for a background task; never block a setup request handler |

Every option has a default; `oauth_callbacks=OAuthCallbackOptions()` is sufficient. Defaults apply to framework
configuration, not to required relay wire fields: the framework still sends state, proof challenge and actual
advertised callback port. Version 1 uses an HTTP local listener (`callback_scheme="http"`); selecting another
relay origin does not enable TLS on the local listener.

`OAuthCallbackResult` contains `state`, `code: str | None`, and `error: str | None`, with exactly one of code/error
set. Code and proof fields must be excluded from `repr()` and logs. Results are memory-only, delivered once to
the integration, and cleared when setup completes or aborts. A session future/result represents the same
completion; polling `result` must not independently consume a second provider code.

Errors should distinguish missing/outside-setup session access, bind failure, relay unavailable, expiry, user denial,
malformed response, and redemption failure. Error messages must not include callback URLs, codes, proofs,
Client Secrets or tokens.

### Simple setup-flow integration

The framework attaches the session to the flow instance. Existing setup forms remain usable: a step reads
`self.oauth_session`, presents the provider link, and offers a Continue button. On submission it reads
`session.result`; if still pending, it redisplays the waiting screen. On receipt it performs its provider token
exchange. The flow must serialize Continue submissions and track exchange-in-progress/completed state so
repeated reads of the same result cannot exchange its code twice. The callback listener resolves the session
in the background regardless of whether the user has pressed Continue.

Automatic listener/session management is required; automatic mutation of arbitrary forms, opening the provider
link, or performing provider token exchange is not. Developers still supply their authorization link and
provider-specific exchange, but do not build an HTTP server or implement the relay protocol.

### Automatic lifecycle and setup ownership

- Before the first setup step, validate options, acquire the driver's setup ownership, bind the listener,
  register the relay session and attach it to the flow. Only then invoke integration setup code. Bound and
  advertised ports must be permitted. Registration or bind failures fail setup with a useful error and release
  partially acquired resources; never display an authorization link for an unregistered session.
- Allow one active setup attempt per driver, including reauthentication. Reject concurrent entry as busy;
  an explicit replacement must cancel and fully clean up the previous attempt before starting a new one.
  This is a per-driver guarantee, not a host-wide lock across independent integration processes.
- Repeated setup messages/form submissions reuse the same session and expiry. They must not bind again,
  register another session, or reset the timeout. Distinguish a continuation from a new attempt using the
  framework's setup identity; late completion/cleanup from an old attempt must not affect its replacement.
- The timeout starts at relay registration, including time spent on credential or other preliminary forms.
  Use the earlier of relay expiry and the configured local deadline, measured locally with a monotonic timer.
  Do not silently renew a session whose provider link might already be open. On expiry or denial, show a clear
  restart action; restarting setup creates fresh state/proof and a new provider link automatically.
- After a valid callback is redeemed (including provider denial), flush the local browser response and close
  the listener. Preserve the result on the setup flow until it completes or aborts, so a later Continue can
  exchange the code. Listener closure must not clear that result or cancel the integration's token exchange.
  Stop the pending-callback timer on receipt; relay expiry must not later overwrite `received` or `denied`.
  The setup flow's own inactivity/abort policy still applies, and provider code expiry can require a restart.
- Setup success, failure, abort, replacement, expiry and driver shutdown all trigger idempotent cleanup.
  For pending registrations, send best-effort authenticated relay cancellation with a bounded timeout. Always
  release sockets, tasks and framework HTTP resources even if cloud cancellation fails. Cleanup must also work
  if cancellation arrives during bind/registration; retain the generated state/proof long enough to cancel a
  registration that may have succeeded despite a lost response, then discard them.
- Startup, device reconnect and ordinary token refresh never activate this listener. Options opt the entire
  setup attempt into OAuth: non-OAuth setup branches must not receive these options. If a future integration
  needs mixed authentication branches or a long preauthorization wizard, it will need an explicit framework
  lifecycle hook for entry into the OAuth step; that is outside this automatic-at-setup-entry contract.

## Listener behavior

- Own one temporary listener and one state-bound session for the active setup attempt. Default to port 10999.
  If that port is busy, fail setup clearly; never silently select another fixed port or evict another listener.
  A single setup within one driver does not prevent another process on the same host using port 10999.
  Deployments sharing a network namespace must serialize setup across processes or configure distinct ports;
  explicit `port=0` is available when ephemeral listeners are reachable. Use the actual bound port in registration
  unless `advertised_port` overrides it.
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
- Validate the request's Host against the expected browser-facing port (`advertised_port` when set, otherwise
  the bound port) and acceptable local hostnames/addresses; account for explicitly configured container mapping;
  never use an attacker-supplied Host to choose the relay or token endpoint.
- Redeem only against the fixed configured HTTPS relay origin, without following redirects. Verify that the
  returned state exactly matches the pending state and exactly one expected result field is present.
- Time out outbound relay calls, cap response sizes, and require JSON. Use normal TLS certificate validation.
- If redemption succeeds, resolve the session and return a minimal, noncacheable HTML page telling the user to
  return to integration setup. If the provider denied access, clearly report that. Token exchange success
  remains the integration's responsibility.
- Close the listener after the callback response has been flushed and the session is terminal. Also close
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
The default provider-facing redirect URI is `https://connect.unfurled.link/oauth/callback`.
An overridden relay origin uses the same `/oauth/callback` path.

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
  "callback_port": 10999,
  "callback_scheme": "http"
}
```

Response `201`:

```json
{
  "state": "<same-state>",
  "expires_at": 1797279000000,
  "redirect_uri": "https://connect.unfurled.link/oauth/callback",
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
use **Your integration** on both the relay and browser. The framework uses that default in
`OAuthCallbackOptions.integration_name`; it must not substitute a specific provider name. Labels are inserted
into the page as plain text. The integration constructs the authorization URL and handles token exchange/refresh
itself. The relay is provider-agnostic and
has no token proxy or refresh endpoint. Users register their own provider application credentials locally, or an
integration can use another credential model appropriate to its provider.

This version supports OAuth authorization-code callbacks delivered as query parameters with HTTP GET. It does
not support `response_mode=form_post`, fragment/implicit-flow tokens, device-code grants, token refresh, or a
provider which refuses the registered public callback address. Existing provider-specific token brokers are separate from this relay.

The integration host must expose the listener port to the user's LAN browser. Direct installation on a Remote
requires verification that its integration packaging/network rules permit that port. Docker on Linux can use
host networking; bridge networking needs an explicit port mapping and an advertised port matching that mapping.
For a mapped/container setup, map the default `10999` port or configure `port` and `advertised_port` explicitly;
never assume the container's ephemeral port is reachable from the browser. `0.0.0.0` is a bind address, not a
destination for the browser; the user enters the integration host's reachable LAN address on the relay page.

## Acceptance tests for the framework implementation

1. With options absent/`None`, no socket/network/task creation. With `OAuthCallbackOptions()`, automatically
   bind `0.0.0.0:10999` and register against `https://connect.unfurled.link` before the first setup step. Driver
   construction/startup, reconnect and token refresh alone do not bind or register. Every option is optional.
2. Start/finish/cancel/timeout/shutdown release all resources, including partial-start failures.
3. A second setup within a driver is rejected as busy or explicitly replaces the first after cleanup. Repeated
   submissions reuse its session. Two processes contending for 10999 produce a clear bind error; distinct fixed
   ports or explicit ephemeral ports allow independent setups. A wrong integration/state cannot consume a grant.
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
9. Default and overridden integration labels reach the completion page; null/blank labels use the fallback.
   Bound and advertised port restrictions, ephemeral selection retries and mapped ports are validated.
10. Expiry includes preliminary setup steps and is not extended by Continue. Restart creates fresh state/proof;
    an old callback or late cleanup cannot resolve or close the replacement session. A received result survives
    listener closure until setup exits, and no provider code is exchanged twice on repeated Continue submissions.

## Reference implementation and sources

- Matching relay implementation: [worker.js](../src/worker.js).
- Deployment, custom domain and Free plan instructions: [relay README](../README.md).
- Home Assistant's OAuth callback receiver: [OAuth2AuthorizeCallbackView](https://github.com/home-assistant/core/blob/dev/homeassistant/helpers/config_entry_oauth2_flow.py).
- Home Assistant OAuth setup support: [OAuth configuration](https://developers.home-assistant.io/docs/config_entries_config_flow_handler/).
- OAuth native-app redirect guidance: [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252#section-7.3).
