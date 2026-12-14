/** OAuth callback relay. Application secrets and token exchange stay local. */
import { TTL_MS, HttpError, callbackInput, challenge, equal, opaque, randomSecret, sessionInput } from "../public/protocol.js";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

async function readJson(request) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    throw new HttpError(415, "Use application/json.");
  }
  if (!request.body) throw new HttpError(400, "A JSON body is required.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 8192) {
      await reader.cancel();
      throw new HttpError(413, "Request is too large.");
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  let value;
  try { value = JSON.parse(text); } catch { throw new HttpError(400, "Invalid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Expected a JSON object.");
  return value;
}

async function inSession(env, state, action, input) {
  const id = env.OAUTH_SESSIONS.idFromName(opaque(state, "state"));
  return env.OAUTH_SESSIONS.get(id).fetch(new Request(`https://session.internal/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }));
}

async function route(request, env) {
  const url = new URL(request.url);
  // Wrangler's loopback HTTP development server is the only HTTP exception.
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new HttpError(400, "The OAuth relay requires HTTPS.");
  }
  if (request.method === "GET" && ["/", "/complete", "/app.js", "/style.css", "/protocol.js"].includes(url.pathname)) {
    const assetUrl = new URL(url);
    if (["/", "/complete"].includes(url.pathname)) assetUrl.pathname = "/index.html";
    const asset = await env.ASSETS.fetch(new Request(assetUrl, request));
    const headers = new Headers(asset.headers);
    headers.set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    return new Response(asset.body, { status: asset.status, headers });
  }
  if (request.method === "GET" && url.pathname === "/oauth/callback") {
    const input = callbackInput(url);
    const response = await inSession(env, input.state, "callback", input);
    const result = await response.json();
    if (!response.ok) throw new HttpError(response.status, result.message);
    // Codes disappear from the address bar. The ticket is in a URL fragment,
    // which the browser does not send in its request for the completion page.
    const fragment = new URLSearchParams({ ticket: result.ticket, state: input.state });
    return new Response(null, { status: 303, headers: { Location: `${url.origin}/complete#${fragment}` } });
  }
  if (request.method === "GET" && url.pathname === "/health") return json({ status: "ok", protocol_version: 1 });
  if (request.method === "POST" && ["/v1/sessions", "/v1/sessions/info", "/v1/sessions/redeem", "/v1/sessions/cancel"].includes(url.pathname)) {
    const input = await readJson(request);
    opaque(input.state, "state");
    const action = url.pathname === "/v1/sessions" ? "create" : url.pathname.split("/").at(-1);
    const response = await inSession(env, input.state, action, input);
    if (action === "create" && response.ok) {
      const result = await response.json();
      return json({ ...result, redirect_uri: `${url.origin}/oauth/callback`, protocol_version: 1 }, 201);
    }
    return response;
  }
  throw new HttpError(404, "Page not found. Start from your integration's setup screen.");
}

export default {
  async fetch(request, env) {
    let response;
    try {
      response = await route(request, env);
    } catch (error) {
      // Never log incoming URLs, codes, redemption proofs or request bodies.
      response = json({ message: error instanceof HttpError ? error.message : "The relay is temporarily unavailable." },
        error instanceof HttpError ? error.status : 503);
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store, max-age=0");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    return new Response(response.body, { status: response.status, headers });
  },
};

/** SQLite-backed Durable Objects are available on Cloudflare Workers Free. */
export class OAuthSession {
  constructor(ctx) { this.ctx = ctx; }

  async fetch(request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try { return await this.handle(new URL(request.url).pathname, await readJson(request)); }
      catch (error) {
        return json({ message: error instanceof HttpError ? error.message : "The session could not be processed." },
          error instanceof HttpError ? error.status : 503);
      }
    });
  }

  async handle(action, input) {
    const saved = await this.ctx.storage.get("session");
    const now = Date.now();
    if (saved && saved.expires_at <= now) {
      await this.ctx.storage.deleteAll();
      throw new HttpError(410, "This setup session expired. Start again from your integration.");
    }
    if (action === "/create") {
      if (saved) throw new HttpError(409, "This setup session already exists.");
      const config = sessionInput(input);
      const session = { ...config, expires_at: now + TTL_MS, ticket: null, result: null };
      await this.ctx.storage.put("session", session);
      await this.ctx.storage.setAlarm(session.expires_at);
      return json({ state: session.state, expires_at: session.expires_at }, 201);
    }
    if (!saved) throw new HttpError(410, "This setup session is no longer available. Start again from your integration.");
    if (action === "/callback") {
      if (saved.ticket) throw new HttpError(409, "This authorization response has already been received.");
      saved.ticket = randomSecret();
      saved.result = input.result;
      await this.ctx.storage.put("session", saved);
      return json({ ticket: saved.ticket });
    }
    if (action === "/info") {
      if (!saved.ticket || !equal(saved.ticket, input.ticket)) throw new HttpError(403, "Invalid setup ticket.");
      return json({ integration_name: saved.integration_name, callback_port: saved.callback_port,
        callback_scheme: saved.callback_scheme, expires_at: saved.expires_at, denied: Boolean(saved.result.error) });
    }
    if (action === "/redeem" || action === "/cancel") {
      opaque(input.redemption_secret, "redemption proof");
      if (!equal(await challenge(input.redemption_secret), saved.redemption_challenge)) {
        throw new HttpError(403, "Invalid setup proof.");
      }
      if (action === "/redeem" && (!saved.ticket || !equal(saved.ticket, input.ticket))) {
        throw new HttpError(403, "Invalid setup ticket.");
      }
      const result = saved.result;
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return action === "/cancel" ? json({ cancelled: true }) : json(result);
    }
    throw new HttpError(404, "Unknown session operation.");
  }

  async alarm() { await this.ctx.storage.deleteAll(); }
}
