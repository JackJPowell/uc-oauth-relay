import { DEFAULT_INTEGRATION_NAME, OPAQUE, callbackDestination } from "/protocol.js";

const byId = (id) => document.getElementById(id);
const input = byId("remote-address");
const button = byId("connect-button");
const remember = byId("remember-address");
const error = byId("input-error");
const destination = byId("destination");
const fragment = new URLSearchParams(location.hash.slice(1));
const ticket = fragment.get("ticket");
const state = fragment.get("state");
const STORAGE_KEY = "remote-connect.address.v1";
let session = null;
let expiryTimer;

function terminal(title, message) {
  session = null;
  input.disabled = button.disabled = remember.disabled = true;
  byId("card-title").textContent = title;
  byId("status-message").textContent = message;
  byId("status-icon").classList.add("status-error");
  destination.hidden = true;
  byId("expiry-note").textContent = "Start again from your integration's setup screen.";
}

function target(showError = false) {
  error.hidden = true;
  input.removeAttribute("aria-invalid");
  if (!session || !input.value.trim()) { button.disabled = true; destination.hidden = true; return null; }
  try {
    const url = callbackDestination(input.value, session, ticket, state);
    byId("destination-text").textContent = `${url.origin}${url.pathname}`;
    destination.hidden = false;
    button.disabled = false;
    return url;
  } catch (problem) {
    destination.hidden = true;
    button.disabled = true;
    if (showError) {
      error.textContent = problem.message;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
    }
    return null;
  }
}

input.addEventListener("input", () => target(false));
input.addEventListener("blur", () => target(true));
byId("connect-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!session || Date.now() >= session.expires_at) {
    terminal("This connection has expired", "For your privacy, sign-in confirmations expire after 10 minutes. Start a new setup to continue.");
    return;
  }
  const url = target(true);
  if (!url) return;
  try {
    if (remember.checked) {
      const address = new URL(url);
      address.port = address.search = address.hash = "";
      address.pathname = "/";
      localStorage.setItem(STORAGE_KEY, address.origin);
    } else localStorage.removeItem(STORAGE_KEY);
  } catch { /* Browser storage is optional, including private browsing. */ }
  button.textContent = "Opening your Remote…";
  button.disabled = true;
  // This is a top-level navigation, not an AJAX request to a private network.
  // Only an opaque ticket and state are sent locally; the code is redeemed
  // by the integration over HTTPS with its private proof.
  location.assign(url.href);
});

async function load() {
  if (!OPAQUE.test(ticket ?? "") || !OPAQUE.test(state ?? "")) {
    byId("card-title").textContent = "Start from your integration";
    byId("status-message").textContent = "Open integration setup on your Remote and choose the account you want to connect. You'll return here after signing in.";
    byId("intro").textContent = "A simple way to connect your accounts to your Remote.";
    byId("expiry-note").textContent = "No sign-in confirmation is attached to this page.";
    return;
  }
  try {
    const response = await fetch("/v1/sessions/info", { method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket, state }) });
    const result = await response.json();
    if (!response.ok) {
      terminal("This connection is unavailable", result.message || "Start a new connection from your integration.");
      return;
    }
    session = result;
    const label = typeof result.integration_name === "string" && result.integration_name.trim()
      ? result.integration_name.trim() : DEFAULT_INTEGRATION_NAME;
    byId("integration-label").textContent = label.toUpperCase();
    byId("card-title").textContent = result.denied ? "Return to your Remote" : "Ready to finish setup";
    byId("status-message").textContent = result.denied
      ? "Access wasn't granted. Return to your Remote to continue setup or try signing in again."
      : "Enter your Remote's address below to finish connecting your account. Your browser will take you there.";
    button.textContent = result.denied ? "Return to Remote" : "Connect to Remote";
    input.disabled = remember.disabled = false;
    try { input.value = localStorage.getItem(STORAGE_KEY) || ""; } catch { /* Optional preference. */ }
    target();
    const remaining = Math.max(0, result.expires_at - Date.now());
    byId("expiry-note").textContent = `This confirmation expires in about ${Math.ceil(remaining / 60000)} minutes.`;
    expiryTimer = setTimeout(() => terminal("This connection has expired", "Start a new connection from your integration's setup screen."), remaining);
    input.focus();
  } catch {
    terminal("We couldn't check your connection", "Check your internet connection and reopen the sign-in link from integration setup.");
  }
}

window.addEventListener("pagehide", () => clearTimeout(expiryTimer));
load();
