/** Shared, provider-independent OAuth relay protocol. */
export const DEFAULT_INTEGRATION_NAME = "Your integration";
export const TTL_MS = 10 * 60 * 1000;
export const CALLBACK_PATH = "/oauth/callback";
export const OPAQUE = /^[A-Za-z0-9_-]{43}$/;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function opaque(value, name = "session") {
  if (typeof value !== "string" || !OPAQUE.test(value)) {
    throw new HttpError(400, `Invalid ${name}. Start again from integration setup.`);
  }
  return value;
}

export function randomSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64url(bytes);
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function challenge(secret) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
}

export function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

function validateCallbackPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, "Invalid callback listener port.");
  }
  if ((port >= 8000 && port <= 9200) || port === 13333) {
    throw new HttpError(400, "Callback listener ports 8000–9200 and 13333 are not allowed.");
  }
}

export function sessionInput(value) {
  opaque(value.state, "state");
  opaque(value.redemption_challenge, "redemption challenge");
  const suppliedLabel = value.integration_name ?? DEFAULT_INTEGRATION_NAME;
  if (typeof suppliedLabel !== "string" || suppliedLabel.length > 80 || /[\u0000-\u001f\u007f]/.test(suppliedLabel)) {
    throw new HttpError(400, "An integration name must be text of at most 80 characters.");
  }
  const label = suppliedLabel.trim() || DEFAULT_INTEGRATION_NAME;
  validateCallbackPort(value.callback_port);
  const scheme = value.callback_scheme ?? "http";
  if (!["http", "https"].includes(scheme)) throw new HttpError(400, "Invalid callback scheme.");
  return {
    state: value.state,
    redemption_challenge: value.redemption_challenge,
    integration_name: label.trim(),
    callback_port: value.callback_port,
    callback_scheme: scheme,
  };
}

export function callbackInput(url) {
  const params = url.searchParams;
  for (const key of ["state", "code", "error"]) {
    if (params.getAll(key).length > 1) throw new HttpError(400, "Repeated OAuth callback parameter.");
  }
  const state = opaque(params.get("state"), "state");
  const code = params.get("code");
  const error = params.get("error");
  if (Boolean(code) === Boolean(error)) throw new HttpError(400, "Expected one authorization code or OAuth error.");
  if (code && (code.length > 4096 || /[\u0000-\u001f\u007f]/.test(code))) {
    throw new HttpError(400, "Invalid authorization code.");
  }
  if (error && !/^[A-Za-z0-9_.-]{1,128}$/.test(error)) throw new HttpError(400, "Invalid OAuth error.");
  return { state, result: code ? { code, state } : { error, state } };
}

/** Never fetch this destination: only navigate the user's browser to it. */
export function callbackDestination(address, session, ticket, state) {
  validateCallbackPort(session.callback_port);
  let url;
  try {
    url = new URL(address.includes("://") ? address.trim() : `http://${address.trim()}`);
  } catch {
    throw new Error("Enter a valid Remote address, such as http://192.168.1.50.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !["", "/"].includes(url.pathname) || !url.hostname || ["0.0.0.0", "[::]"].includes(url.hostname)) {
    throw new Error("Use the Remote's address without a path, password, or query parameters.");
  }
  url.protocol = `${session.callback_scheme}:`;
  url.port = String(session.callback_port);
  url.pathname = CALLBACK_PATH;
  url.search = new URLSearchParams({ ticket: opaque(ticket, "ticket"), state: opaque(state, "state") }).toString();
  return url;
}
