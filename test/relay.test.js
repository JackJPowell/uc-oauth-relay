import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { OAuthSession } from "../src/worker.js";
import { TTL_MS, callbackDestination, challenge, randomSecret } from "../public/protocol.js";

function environment() {
  const sessions = new Map();
  const env = {
    ASSETS: { fetch: async () => new Response("<!doctype html><title>Remote Connect</title>") },
    OAUTH_SESSIONS: {
      idFromName: (name) => name,
      get(name) {
        if (!sessions.has(name)) {
          const values = new Map();
          const storage = {
            alarm: null,
            async get(key) { return structuredClone(values.get(key)); },
            async put(key, value) { values.set(key, structuredClone(value)); },
            async deleteAll() { values.clear(); },
            async setAlarm(value) { this.alarm = value; },
            async deleteAlarm() { this.alarm = null; },
          };
          const ctx = { storage, queue: Promise.resolve(), blockConcurrencyWhile(callback) {
            const result = this.queue.then(callback); this.queue = result.catch(() => {}); return result;
          } };
          sessions.set(name, { ctx, object: new OAuthSession(ctx), values });
        }
        return { fetch: (request) => sessions.get(name).object.fetch(request) };
      },
    },
  };
  return { env, sessions };
}
const post = (path, body) => new Request(`https://connect.example.com${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
async function begin(env, overrides = {}) {
  const state = randomSecret(), proof = randomSecret();
  const registration = { state, redemption_challenge: await challenge(proof), integration_name: "Your integration",
    callback_port: 41327, callback_scheme: "http", ...overrides };
  const response = await worker.fetch(post("/v1/sessions", registration), env);
  return { response, registration, state, proof };
}
const callback = (env, state, code = "provider-code") => worker.fetch(new Request(
  `https://connect.example.com/oauth/callback?${new URLSearchParams({ state, code })}`), env);
async function ready(env) {
  const session = await begin(env); assert.equal(session.response.status, 201);
  const response = await callback(env, session.state); assert.equal(response.status, 303);
  const ticket = new URLSearchParams(new URL(response.headers.get("location")).hash.slice(1)).get("ticket");
  return { ...session, ticket };
}
const redeem = (env, state, ticket, proof) => worker.fetch(post("/v1/sessions/redeem", {
  state, ticket, redemption_secret: proof,
}), env);

test("register, receive, inspect and redeem one time; remove all stored data", async () => {
  const { env, sessions } = environment(); const { response, state, proof, ticket } = await ready(env);
  const registration = await response.json();
  assert.equal(registration.redirect_uri, "https://connect.example.com/oauth/callback");
  assert.equal(registration.protocol_version, 1);
  const info = await worker.fetch(post("/v1/sessions/info", { state, ticket }), env);
  const metadata = await info.json(); assert.equal(info.status, 200);
  assert.equal(metadata.integration_name, "Your integration"); assert.equal(metadata.callback_port, 41327);
  assert.equal(metadata.code, undefined); assert.equal(metadata.redemption_challenge, undefined);
  const response2 = await redeem(env, state, ticket, proof); assert.equal(response2.status, 200);
  assert.deepEqual(await response2.json(), { code: "provider-code", state });
  assert.equal((await redeem(env, state, ticket, proof)).status, 410);
  assert.equal(sessions.get(state).values.size, 0); assert.equal(sessions.get(state).ctx.storage.alarm, null);
});
test("only ticket/state reach the LAN; codes disappear from the completion URL", async () => {
  const { env } = environment(); const { state } = await begin(env);
  const response = await callback(env, state, "private-code"); const location = response.headers.get("location");
  assert.equal(location.includes("private-code"), false); assert.equal(location.includes("?"), false);
  const ticket = new URLSearchParams(new URL(location).hash.slice(1)).get("ticket");
  const target = callbackDestination("http://192.168.1.50:80", { callback_port: 41327, callback_scheme: "http" }, ticket, state);
  assert.equal(target.origin, "http://192.168.1.50:41327"); assert.equal(target.pathname, "/oauth/callback");
  assert.deepEqual([...target.searchParams.keys()], ["ticket", "state"]);
});
test("a stolen ticket or wrong proof cannot consume another session", async () => {
  const { env } = environment(); const { state, proof, ticket } = await ready(env);
  assert.equal((await redeem(env, state, ticket, randomSecret())).status, 403);
  assert.equal((await redeem(env, state, randomSecret(), proof)).status, 403);
  assert.equal((await redeem(env, state, ticket, proof)).status, 200);
});
test("concurrent redemption has exactly one winner", async () => {
  const { env } = environment(); const { state, proof, ticket } = await ready(env);
  const results = await Promise.all([1, 2].map(() => redeem(env, state, ticket, proof)));
  assert.deepEqual(results.map((v) => v.status).sort(), [200, 410]);
});
test("duplicate registration and callbacks cannot replace an existing grant", async () => {
  const { env } = environment(); const { state, registration } = await begin(env);
  assert.equal((await worker.fetch(post("/v1/sessions", registration), env)).status, 409);
  assert.equal((await callback(env, state, "first")).status, 303);
  assert.equal((await callback(env, state, "second")).status, 409);
});
test("ten-minute expiry and cleanup alarms remove abandoned payloads", async () => {
  const { env, sessions } = environment(); const { state, proof, ticket } = await ready(env);
  const storage = sessions.get(state).ctx.storage;
  assert.ok(storage.alarm >= Date.now() + TTL_MS - 1000);
  const data = await storage.get("session"); data.expires_at = Date.now() - 1; await storage.put("session", data);
  assert.equal((await redeem(env, state, ticket, proof)).status, 410);
  const other = await begin(env); await sessions.get(other.state).object.alarm();
  assert.equal(sessions.get(other.state).values.size, 0);
});
test("cancellation needs the private proof and prevents callback completion", async () => {
  const { env } = environment(); const { state, proof } = await begin(env);
  assert.equal((await worker.fetch(post("/v1/sessions/cancel", { state, redemption_secret: randomSecret() }), env)).status, 403);
  assert.equal((await worker.fetch(post("/v1/sessions/cancel", { state, redemption_secret: proof }), env)).status, 200);
  assert.equal((await callback(env, state)).status, 410);
});
test("provider denial is forwarded without reflecting its untrusted description", async () => {
  const { env } = environment(); const { state, proof } = await begin(env);
  const response = await worker.fetch(new Request(`https://connect.example.com/oauth/callback?${new URLSearchParams({
    state, error: "access_denied", error_description: "<script>alert(1)</script>",
  })}`), env); assert.equal(response.status, 303);
  const ticket = new URLSearchParams(new URL(response.headers.get("location")).hash.slice(1)).get("ticket");
  const result = await redeem(env, state, ticket, proof); assert.deepEqual(await result.json(), { state, error: "access_denied" });
});
test("invalid state, duplicate fields and mixed success/error are rejected", async () => {
  const { env } = environment(); const { state } = await begin(env);
  for (const query of ["code=x", "state=bad&code=x", `state=${state}&code=a&code=b`,
    `state=${state}&code=a&error=denied`, `state=${state}&error=%3Cscript%3E`]) {
    assert.equal((await worker.fetch(new Request(`https://connect.example.com/oauth/callback?${query}`), env)).status, 400);
  }
  assert.equal((await callback(env, randomSecret())).status, 410);
});
test("metadata, body size and content type are validated", async () => {
  const { env } = environment();
  for (const overrides of [{ callback_port: 0 }, { callback_port: 65536 }, { callback_scheme: "javascript" },
    { integration_name: "a\nb" }, { redemption_challenge: "short" }]) {
    assert.equal((await begin(env, overrides)).response.status, 400);
  }
  assert.equal((await worker.fetch(post("/v1/sessions", { state: randomSecret(), padding: "a".repeat(9000) }), env)).status, 413);
  const plain = new Request("https://connect.example.com/v1/sessions", { method: "POST", body: "{}" });
  assert.equal((await worker.fetch(plain, env)).status, 415);
});
test("responses are uncacheable; the page denies embedding and external scripts", async () => {
  const { env } = environment(); const page = await worker.fetch(new Request("https://connect.example.com/complete"), env);
  assert.equal(page.status, 200); assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  for (const response of [page, await worker.fetch(new Request("https://connect.example.com/missing"), env)]) {
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
  assert.equal((await worker.fetch(new Request("http://connect.example.com/"), env)).status, 400);
});
test("Remote destinations support LAN, mDNS and IPv6 but reject injected URLs", () => {
  const session = { callback_port: 41327, callback_scheme: "http" };
  for (const input of ["remote.local", "http://192.168.1.50", "http://[fd00::1]", "https://remote.example.com:443"]) {
    const url = callbackDestination(input, session, randomSecret(), randomSecret());
    assert.equal(url.port, "41327"); assert.equal(url.protocol, "http:");
  }
  for (const input of ["javascript://alert(1)", "http://user:pass@remote.local", "http://remote.local/path",
    "http://remote.local/?secret=1", "http://remote.local/#x", "http://0.0.0.0"]) {
    assert.throws(() => callbackDestination(input, session, randomSecret(), randomSecret()));
  }
});


test("callback registration and destinations enforce the Remote port restrictions", async () => {
  const { env } = environment();
  for (const port of [8000, 8787, 9200, 13333]) {
    assert.equal((await begin(env, { callback_port: port })).response.status, 400);
    assert.throws(() => callbackDestination("remote.local", { callback_port: port, callback_scheme: "http" },
      randomSecret(), randomSecret()), /not allowed/);
  }
  for (const port of [7999, 9201, 13332, 13334, 18765, 41327]) {
    assert.equal((await begin(env, { callback_port: port })).response.status, 201);
    assert.equal(callbackDestination("remote.local", { callback_port: port, callback_scheme: "http" },
      randomSecret(), randomSecret()).port, String(port));
  }
});

test("integration names are dynamic and missing or blank names use a neutral fallback", async () => {
  const { env } = environment();
  for (const supplied of [undefined, null, "", "   ", "Music Account", "Lighting Service", "<b>Plain text</b>"]) {
    const { state } = await begin(env, { integration_name: supplied });
    const response = await callback(env, state);
    assert.equal(response.status, 303);
    const ticket = new URLSearchParams(new URL(response.headers.get("location")).hash.slice(1)).get("ticket");
    const result = await worker.fetch(post("/v1/sessions/info", { state, ticket }), env);
    const label = typeof supplied === "string" && supplied.trim() ? supplied.trim() : "Your integration";
    assert.equal((await result.json()).integration_name, label);
  }
});
