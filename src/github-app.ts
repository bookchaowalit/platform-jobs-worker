// GitHub App installation tokens (owner decision 2026-11-28: one GitHub App replaces the PATs).
// When GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are both set, each github_workflow job gets a token
// minted for its own repository only, with `actions: write` and `metadata: read`. When either is
// unset, the Worker keeps using GITHUB_DISPATCH_TOKEN as before.
//
// Never put the key, the App JWT or a token in a log line or an error message: errors carry the
// HTTP status and the owner/repository only.

export interface GitHubAppEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_DISPATCH_TOKEN?: string;
}

export const GITHUB_API = 'https://api.github.com';
export const USER_AGENT = 'solo-empire-jobs';
// The token can dispatch and read runs (actions) on one repository, nothing else.
export const TOKEN_PERMISSIONS = { actions: 'write', metadata: 'read' } as const;
// Re-mint a cached token once less than this much of its hour is left.
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const APP_TIMEOUT_MS = 15_000;

export class GitHubAppError extends Error {
  override name = 'GitHubAppError';
}

export const PKCS1_KEY_ERROR =
  'GITHUB_APP_PRIVATE_KEY is a PKCS#1 key ("BEGIN RSA PRIVATE KEY"); the Worker (WebCrypto) needs PKCS#8. ' +
  'Convert it with `openssl pkcs8 -topk8 -nocrypt -in app.pem -out app.pkcs8.pem` and store the result.';

export function appConfigured(env: GitHubAppEnv): boolean {
  return Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY);
}

export function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': USER_AGENT,
  };
}

// PEM (PKCS#8 only) to DER bytes. Literal `\n` sequences (common in env vars) count as newlines.
export function pkcs8Der(pem: string): Uint8Array<ArrayBuffer> {
  const text = pem.replace(/\\n/g, '\n').trim();
  if (text.includes('BEGIN RSA PRIVATE KEY')) throw new GitHubAppError(PKCS1_KEY_ERROR);
  const match = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(text);
  if (!match) throw new GitHubAppError('GITHUB_APP_PRIVATE_KEY is not a PEM "BEGIN PRIVATE KEY" (PKCS#8) key');
  let binary: string;
  try {
    binary = atob(match[1].replace(/\s+/g, ''));
  } catch {
    throw new GitHubAppError('GITHUB_APP_PRIVATE_KEY has an invalid base64 body');
  }
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
  return der;
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const encodeJson = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));

// Module-scope caches: an isolate serves many requests, and each entry is safe to share.
let keyCache: { pem: string; key: Promise<CryptoKey> } | null = null;

// Installation ids and tokens belong to one App (id + key). A secret update can keep the same
// isolate, so a different App gets a new cache object. Each call takes the object once at its
// start and writes only to it, so a call of the old App that finishes late cannot put an old
// token or installation id into the new App's cache.
interface AppCache {
  readonly app: string;
  readonly installations: Map<string, number>;
  readonly tokens: Map<string, { token: string; expiresAt: number }>;
}
let appCache: AppCache | null = null;

export function resetGitHubAppCache(): void {
  keyCache = null;
  appCache = null;
}

function cacheFor(env: GitHubAppEnv): AppCache {
  const app = `${env.GITHUB_APP_ID}\n${env.GITHUB_APP_PRIVATE_KEY}`;
  if (appCache?.app !== app) appCache = { app, installations: new Map(), tokens: new Map() };
  return appCache;
}

// GitHub rejected this token (401, e.g. revoked before expiry): forget it so the next try mints a
// new one. Only that exact token is dropped; a newer one minted meanwhile stays.
export function dropInstallationToken(env: GitHubAppEnv, repo: string, token: string): void {
  const tokens = appCache?.app === `${env.GITHUB_APP_ID}\n${env.GITHUB_APP_PRIVATE_KEY}` ? appCache.tokens : null;
  if (tokens?.get(repo)?.token === token) tokens.delete(repo);
}

function signingKey(pem: string): Promise<CryptoKey> {
  if (keyCache?.pem !== pem) {
    const der = pkcs8Der(pem);
    const key = crypto.subtle
      .importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
      .catch(() => {
        keyCache = null;
        throw new GitHubAppError('GITHUB_APP_PRIVATE_KEY could not be imported as an RSA PKCS#8 key');
      });
    keyCache = { pem, key };
  }
  return keyCache.key;
}

// App JWT: RS256, iat 60 s in the past (clock skew), exp 9 min ahead (GitHub allows 10).
export async function appJwt(appId: string, pem: string, nowMs = Date.now()): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  const unsigned = `${encodeJson({ alg: 'RS256', typ: 'JWT' })}.${encodeJson({ iat: now - 60, exp: now + 540, iss: appId })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey(pem), new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

function appFetch(path: string, jwt: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: { ...githubHeaders(jwt), ...(init.body ? { 'content-type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(APP_TIMEOUT_MS),
  });
}

// Installation id for an owner: the org endpoint first, then the user endpoint.
async function installationId(owner: string, jwt: string, installationCache: Map<string, number>): Promise<number> {
  const cached = installationCache.get(owner);
  if (cached !== undefined) return cached;
  const enc = encodeURIComponent(owner);
  let res = await appFetch(`/orgs/${enc}/installation`, jwt);
  if (res.status === 404) res = await appFetch(`/users/${enc}/installation`, jwt);
  if (!res.ok) throw new GitHubAppError(`GitHub App installation lookup failed for owner ${owner} (HTTP ${res.status})`);
  const body = (await res.json()) as { id?: unknown };
  if (typeof body.id !== 'number') throw new GitHubAppError(`GitHub App installation lookup for owner ${owner} returned no id`);
  installationCache.set(owner, body.id);
  return body.id;
}

// A token for one repository ("owner/name"), cached until 5 minutes before it expires.
export async function installationToken(env: GitHubAppEnv, repo: string, nowMs = Date.now()): Promise<string> {
  const cache = cacheFor(env);
  const cached = cache.tokens.get(repo);
  if (cached && cached.expiresAt - nowMs > TOKEN_REFRESH_MARGIN_MS) return cached.token;
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new GitHubAppError(`not an owner/name repository: ${repo}`);
  const jwt = await appJwt(env.GITHUB_APP_ID!, env.GITHUB_APP_PRIVATE_KEY!, nowMs);
  const id = await installationId(owner, jwt, cache.installations);
  const res = await appFetch(`/app/installations/${id}/access_tokens`, jwt, {
    method: 'POST',
    body: JSON.stringify({ repositories: [name], permissions: TOKEN_PERMISSIONS }),
  });
  if (!res.ok) {
    // A removed or re-created installation: look it up again next time.
    if (res.status === 404) cache.installations.delete(owner);
    throw new GitHubAppError(`GitHub App token mint failed for ${repo} (HTTP ${res.status})`);
  }
  const body = (await res.json()) as { token?: unknown; expires_at?: unknown };
  const expiresAt = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : Number.NaN;
  if (typeof body.token !== 'string' || Number.isNaN(expiresAt)) {
    throw new GitHubAppError(`GitHub App token mint for ${repo} returned no token`);
  }
  cache.tokens.set(repo, { token: body.token, expiresAt });
  return body.token;
}

// The bearer for a github_workflow job: an App token when the App vars are set (they win),
// else GITHUB_DISPATCH_TOKEN, else undefined (the job is retried and parks after 5 tries).
export async function githubToken(env: GitHubAppEnv, repo: string): Promise<string | undefined> {
  if (appConfigured(env)) return installationToken(env, repo);
  return env.GITHUB_DISPATCH_TOKEN || undefined;
}
