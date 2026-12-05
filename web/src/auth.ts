import { UserManager, WebStorageStateStore, type User } from "oidc-client-ts";

// Kanidm OIDC public client, declared as the `spotify` oidc resource in the k8s app.yaml. The
// API validates the access token's audience.
const AUTHORITY = "https://idm.anurag.sh/oauth2/openid/spotify";
const CLIENT_ID = "spotify";
// The subgraph's scopes are Kanidm supplementary scope maps: a token only carries one the client
// asks for, and the router's passport passes on just those. The web only reads.
const API_SCOPES = ["spotify:history:read"];
const SCOPE = ["openid", "email", "profile", "groups", ...API_SCOPES].join(" ");

// Local development runs the API with AUTH_DISABLED, so skip the Kanidm round-trip. Set
// VITE_AUTH_DISABLED=true to do the same in a production build.
export const AUTH_DISABLED =
  import.meta.env.DEV || import.meta.env.VITE_AUTH_DISABLED === "true";

// Both the signed-in user and the transient signin state (PKCE verifier + state) live in
// localStorage so they survive the full-page redirect to Kanidm and back.
const store = new WebStorageStateStore({ store: window.localStorage });

const userManager = AUTH_DISABLED
  ? null
  : new UserManager({
      authority: AUTHORITY,
      client_id: CLIENT_ID,
      redirect_uri: `${window.location.origin}/callback`,
      post_logout_redirect_uri: window.location.origin,
      response_type: "code",
      scope: SCOPE,
      automaticSilentRenew: true,
      userStore: store,
      stateStore: store,
    });

let currentUser: User | null = null;

export function getAccessToken(): string | null {
  return currentUser?.access_token ?? null;
}

/** Display name of the signed-in user, or null when auth is disabled. */
export function currentUserName(): string | null {
  const profile = currentUser?.profile;
  return profile?.name ?? profile?.preferred_username ?? null;
}

/** Where sign-out lands; this page never redirects to Kanidm on its own. */
export const SIGNED_OUT_PATH = "/signed-out";

/**
 * Kanidm has no end-session endpoint (so signoutRedirect() can't work): revoke this app's
 * tokens, forget the stored user and land on a page that doesn't sign straight back in.
 * Kanidm's own login session survives, so signing in again from there is immediate.
 */
export async function signOut(): Promise<void> {
  if (!userManager) return;
  try {
    await userManager.revokeTokens();
  } catch (e) {
    // Still sign out locally; the tokens expire on their own.
    console.warn("token revocation failed", e);
  }
  await userManager.removeUser();
  currentUser = null;
  window.location.assign(SIGNED_OUT_PATH);
}

/** Starts a fresh sign-in, e.g. after the API rejects an expired token. Navigates away. */
export async function signInAgain(): Promise<never> {
  await userManager?.signinRedirect();
  return new Promise<never>(() => {});
}

// Tokens from before a scope was added lack it, and refreshing keeps the old scopes.
function hasApiScopes(user: User): boolean {
  const granted = new Set(user.scope?.split(" "));
  return API_SCOPES.every((scope) => granted.has(scope));
}

// Resolves once a valid access token is held (immediately when auth is disabled), driving
// the redirect flow when needed.
export async function ensureAuthenticated(): Promise<void> {
  if (!userManager || window.location.pathname === SIGNED_OUT_PATH) return;

  const params = new URLSearchParams(window.location.search);
  const callback = window.location.pathname === "/callback" && params.has("code");
  if (callback) {
    try {
      currentUser = await userManager.signinRedirectCallback();
    } catch (e) {
      // Strip the consumed code/state so a reload can't replay this callback.
      window.history.replaceState({}, "", "/");
      throw new Error(
        `Sign-in failed during token exchange: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
    window.history.replaceState({}, "", "/");
  }

  currentUser = currentUser ?? (await userManager.getUser());
  // A fresh sign-in is taken as is, so a token Kanidm keeps the scope from can't loop.
  const stale = currentUser && !callback && !hasApiScopes(currentUser);
  if (!currentUser || currentUser.expired || stale) {
    await userManager.signinRedirect();
    // signinRedirect navigates away; never resolve.
    return new Promise<never>(() => {});
  }

  userManager.events.addUserLoaded((user) => {
    currentUser = user;
  });
}
