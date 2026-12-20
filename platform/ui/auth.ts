export interface Config {
  controlApi: string;
  cognitoDomain: string;
  clientId: string;
  redirectUri: string;
}
const b64 = (value: Uint8Array) =>
  btoa(String.fromCharCode(...value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export async function login(config: Config) {
  const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
  const state = b64(crypto.getRandomValues(new Uint8Array(32)));
  sessionStorage.setItem("login_verifier", verifier);
  sessionStorage.setItem("login_state", state);
  const challenge = b64(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  const url = new URL("/oauth2/authorize", config.cognitoDomain);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: "openid email",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  location.assign(url);
}
export async function callback(config: Config): Promise<string | undefined> {
  const params = new URLSearchParams(location.search);
  const code = params.get("code");
  if (!code) return;
  const verifier = sessionStorage.getItem("login_verifier");
  const state = sessionStorage.getItem("login_state");
  sessionStorage.removeItem("login_verifier");
  sessionStorage.removeItem("login_state");
  history.replaceState({}, "", location.pathname);
  if (!verifier || !state || params.get("state") !== state)
    throw new Error("Login could not be verified. Please sign in again.");
  const response = await fetch(new URL("/oauth2/token", config.cognitoDomain), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      code,
      code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error("Sign-in failed.");
  const value = await response.json();
  return value.id_token;
}
