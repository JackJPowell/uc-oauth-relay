/** Run against `wrangler dev --local`; never use real provider credentials. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { challenge, randomSecret } from "../public/protocol.js";

const origin = process.argv[2] || "http://127.0.0.1:18765";
const integrationName = process.argv[3] ?? "Your integration";
const post = (path, body) => fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function begin() {
  const state = randomSecret(), secret = randomSecret();
  const response = await post("/v1/sessions", { state, redemption_challenge: await challenge(secret),
    integration_name: integrationName, callback_port: 41327, callback_scheme: "http" });
  assert.equal(response.status, 201, await response.text());
  const callback = await fetch(origin + "/oauth/callback?" + new URLSearchParams({ code: "local-preview-only", state }), { redirect: "manual" });
  assert.equal(callback.status, 303, await callback.text());
  const url = callback.headers.get("location");
  const ticket = new URLSearchParams(new URL(url).hash.slice(1)).get("ticket");
  return { state, secret, ticket, url };
}
for (const path of ["/", "/complete", "/app.js", "/style.css", "/protocol.js", "/health"]) {
  const response = await fetch(origin + path);
  assert.equal(response.status, 200, path);
  assert.match(response.headers.get("cache-control"), /no-store/);
}
const first = await begin();
const info = await post("/v1/sessions/info", { state: first.state, ticket: first.ticket });
assert.equal(info.status, 200);
assert.equal((await info.json()).integration_name, integrationName.trim() || "Your integration");
const attempts = await Promise.all([1, 2].map(() => post("/v1/sessions/redeem", {
  state: first.state, ticket: first.ticket, redemption_secret: first.secret,
})));
assert.deepEqual(attempts.map((response) => response.status).sort(), [200, 410]);
const success = attempts.find((response) => response.status === 200);
assert.deepEqual(await success.json(), { code: "local-preview-only", state: first.state });
const second = await begin();
assert.equal((await post("/v1/sessions/cancel", { state: second.state, redemption_secret: second.secret })).status, 200);
assert.equal((await post("/v1/sessions/info", { state: second.state, ticket: second.ticket })).status, 410);
const preview = await begin();
await writeFile("/tmp/uc-oauth-preview.json", JSON.stringify({ url: preview.url, integration_name: integrationName.trim() || "Your integration" }));
console.log("Local Cloudflare runtime: assets, registration, callback, metadata, concurrent redemption and cancellation passed.");
console.log("A mock completion URL is available in /tmp/uc-oauth-preview.json for visual review (expires in 10 minutes).");
