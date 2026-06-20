// Service worker: PKCE OAuth2 against Azure AD, token cache/refresh, side-panel activation.

const CLIENT_ID = '10c9e900-db54-4aa1-979e-1351338a8c9b';
const AUTHORITY = 'https://login.microsoftonline.com/common';
const AUTHORIZE_ENDPOINT = `${AUTHORITY}/oauth2/v2.0/authorize`;
const TOKEN_ENDPOINT = `${AUTHORITY}/oauth2/v2.0/token`;
const SCOPES = [
  'openid',
  'profile',
  'offline_access',
  'https://graph.microsoft.com/DeviceManagementConfiguration.Read.All'
];
const STORAGE_KEY = 'msAuth';
const EXPIRY_BUFFER_MS = 60 * 1000;

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

function base64UrlEncode(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(len) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return arr;
}

async function sha256(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

function decodeJwtClaims(jwt) {
  const payload = jwt.split('.')[1];
  const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(json);
}

async function getStoredAuth() {
  const data = await chrome.storage.session.get(STORAGE_KEY);
  return data[STORAGE_KEY] || null;
}

async function setStoredAuth(auth) {
  await chrome.storage.session.set({ [STORAGE_KEY]: auth });
}

async function clearStoredAuth() {
  await chrome.storage.session.remove(STORAGE_KEY);
}

function tokenResponseToAuth(tokenResponse) {
  const claims = tokenResponse.id_token ? decodeJwtClaims(tokenResponse.id_token) : {};
  return {
    accessToken: tokenResponse.access_token,
    refreshToken: tokenResponse.refresh_token,
    expiresOn: Date.now() + tokenResponse.expires_in * 1000,
    tenantId: claims.tid || null,
    account: claims.preferred_username || claims.name || null
  };
}

async function exchangeCode(code, codeVerifier, redirectUri) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    scope: SCOPES.join(' ')
  });
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);
  return res.json();
}

async function refreshAccessToken(refreshToken) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: SCOPES.join(' ')
  });
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status}`);
  return res.json();
}

async function interactiveSignIn() {
  const redirectUri = chrome.identity.getRedirectURL();
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = await sha256(codeVerifier);
  const state = base64UrlEncode(randomBytes(16));

  const authUrl = new URL(AUTHORIZE_ENDPOINT);
  authUrl.searchParams.set('client_id', CLIENT_ID);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_mode', 'query');
  authUrl.searchParams.set('scope', SCOPES.join(' '));
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);

  const redirectResult = await chrome.identity.launchWebAuthFlow({
    url: authUrl.toString(),
    interactive: true
  });

  const resultUrl = new URL(redirectResult);
  const code = resultUrl.searchParams.get('code');
  const returnedState = resultUrl.searchParams.get('state');
  const error = resultUrl.searchParams.get('error');
  if (error) throw new Error(resultUrl.searchParams.get('error_description') || error);
  if (!code) throw new Error('No authorization code returned');
  if (returnedState !== state) throw new Error('State mismatch');

  const tokenResponse = await exchangeCode(code, codeVerifier, redirectUri);
  const auth = tokenResponseToAuth(tokenResponse);
  await setStoredAuth(auth);
  return auth;
}

async function getValidAccessToken({ allowInteractive = true } = {}) {
  let auth = await getStoredAuth();

  if (auth && auth.expiresOn - EXPIRY_BUFFER_MS > Date.now()) {
    return auth.accessToken;
  }

  if (auth && auth.refreshToken) {
    try {
      const previousRefreshToken = auth.refreshToken;
      const tokenResponse = await refreshAccessToken(auth.refreshToken);
      auth = tokenResponseToAuth(tokenResponse);
      if (!auth.refreshToken) auth.refreshToken = previousRefreshToken;
      await setStoredAuth(auth);
      return auth.accessToken;
    } catch (err) {
      // fall through to interactive
    }
  }

  if (!allowInteractive) return null;

  auth = await interactiveSignIn();
  return auth.accessToken;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'signIn': {
          const auth = await interactiveSignIn();
          sendResponse({ ok: true, account: auth.account, tenantId: auth.tenantId });
          break;
        }
        case 'getToken': {
          const token = await getValidAccessToken({ allowInteractive: message.allowInteractive !== false });
          const auth = await getStoredAuth();
          sendResponse({ ok: true, token, tenantId: auth?.tenantId || null, account: auth?.account || null });
          break;
        }
        case 'getAuthState': {
          const auth = await getStoredAuth();
          sendResponse({ ok: true, signedIn: !!auth, tenantId: auth?.tenantId || null, account: auth?.account || null });
          break;
        }
        case 'signOut': {
          await clearStoredAuth();
          sendResponse({ ok: true });
          break;
        }
        case 'activateSidePanel': {
          if (sender.tab?.id != null) {
            await chrome.sidePanel.setOptions({
              tabId: sender.tab.id,
              path: 'sidepanel/sidepanel.html',
              enabled: true
            });
          }
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
    }
  })();
  return true;
});
