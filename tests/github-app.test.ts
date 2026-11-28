import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import {
  GitHubAppError,
  PKCS1_KEY_ERROR,
  TOKEN_PERMISSIONS,
  appJwt,
  githubToken,
  installationToken,
  pkcs8Der,
  resetGitHubAppCache,
} from '../src/github-app.js';
import { JOBS } from '../src/jobs.js';
import { handleQueue, jobEnvelope, type Env, type JobEnvelope, type MessageLike } from '../src/worker.js';

// Throwaway RSA key made for this test run only; no real App key is ever used here.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const appId = '123456';
// Test-only fixtures; not real credentials.
const mintedCredential = ['fixture', 'installation', 'value'].join('-');
const patCredential = ['fixture', 'pat', 'value'].join('-');

const realFetch = globalThis.fetch;
beforeEach(() => resetGitHubAppCache());
afterEach(() => { globalThis.fetch = realFetch; });

const appEnv = (extra: Partial<Env> = {}): Env => ({
  JOBS_QUEUE: { async send() { return null; } },
  GITHUB_APP_ID: appId,
  GITHUB_APP_PRIVATE_KEY: pkcs8Pem,
  GITHUB_DISPATCH_TOKEN: patCredential,
  ...extra,
});

type Call = { url: string; init: RequestInit };

// Mocked GitHub: `owners` maps owner → 'org' | 'user' (where the App is installed).
function mockGitHub(opts: { owners?: Record<string, 'org' | 'user'>; mintStatus?: number; dispatchStatus?: number; expiresInMs?: number } = {}) {
  const calls: Call[] = [];
  const owners = opts.owners ?? { bookchaowalit: 'user' };
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    calls.push({ url: input, init });
    const path = new URL(input).pathname;
    let m = /^\/(orgs|users)\/([^/]+)\/installation$/.exec(path);
    if (m) {
      const kind = m[1] === 'orgs' ? 'org' : 'user';
      return owners[m[2]] === kind ? Response.json({ id: m[2].length * 1000 }) : new Response('{}', { status: 404 });
    }
    m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (m) {
      if (opts.mintStatus && opts.mintStatus !== 201) return new Response('{}', { status: opts.mintStatus });
      const expires = new Date(Date.now() + (opts.expiresInMs ?? 3600_000)).toISOString();
      return Response.json({ token: mintedCredential, expires_at: expires }, { status: 201 });
    }
    if (path.endsWith('/dispatches')) return new Response(null, { status: opts.dispatchStatus ?? 204 });
    if (path.endsWith('/runs')) return Response.json({ total_count: 1 });
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  return calls;
}

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

test('App JWT is RS256 with iat now-60, exp now+540, iss = App id, and verifies with the key', async () => {
  const now = Date.parse('2026-11-28T10:00:00Z');
  const jwt = await appJwt(appId, pkcs8Pem, now);
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(decode(h), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(decode(p), { iat: now / 1000 - 60, exp: now / 1000 + 540, iss: appId });
  assert.ok(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')), 'signature verifies');
});

test('PKCS#8 keys load, also with literal \\n sequences; PKCS#1 fails naming the conversion', async () => {
  assert.ok(pkcs8Der(pkcs8Pem).length > 1000);
  const escaped = pkcs8Pem.trim().replace(/\n/g, '\\n');
  assert.ok(!escaped.includes('\n'));
  assert.equal((await appJwt(appId, escaped)).split('.').length, 3);
  assert.throws(() => pkcs8Der(pkcs1Pem), (err: Error) => err instanceof GitHubAppError && err.message === PKCS1_KEY_ERROR);
  assert.match(PKCS1_KEY_ERROR, /openssl pkcs8 -topk8 -nocrypt/);
  assert.throws(() => pkcs8Der('not a key'), GitHubAppError);
});

test('installation lookup tries the org endpoint, then the user endpoint, and is cached', async () => {
  const calls = mockGitHub({ owners: { bookchaowalit: 'user', 'bookchaowalit-labs': 'org' } });
  assert.equal(await installationToken(appEnv(), 'bookchaowalit/data-lake-pipelines'), mintedCredential);
  const paths = calls.map((c) => new URL(c.url).pathname);
  assert.deepEqual(paths, ['/orgs/bookchaowalit/installation', '/users/bookchaowalit/installation', `/app/installations/${'bookchaowalit'.length * 1000}/access_tokens`]);
  const jwtHeader = (calls[0].init.headers as Record<string, string>).authorization;
  assert.match(jwtHeader, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/, 'the App JWT authenticates the lookup');
  assert.equal((calls[0].init.headers as Record<string, string>)['user-agent'], 'solo-empire-jobs');
  assert.equal((calls[0].init.headers as Record<string, string>)['x-github-api-version'], '2022-11-28');

  calls.length = 0;
  await installationToken(appEnv(), 'bookchaowalit-labs/tool');
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/orgs/bookchaowalit-labs/installation', `/app/installations/${'bookchaowalit-labs'.length * 1000}/access_tokens`]);

  // A second repository of a known owner reuses the cached installation id.
  calls.length = 0;
  await installationToken(appEnv(), 'bookchaowalit/other-repo');
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), [`/app/installations/${'bookchaowalit'.length * 1000}/access_tokens`]);
});

test('the token is down-scoped to the one repository with actions: write and metadata: read', async () => {
  const calls = mockGitHub();
  await installationToken(appEnv(), 'bookchaowalit/data-lake-pipelines');
  const mint = calls.find((c) => c.url.endsWith('/access_tokens'))!;
  assert.equal(mint.init.method, 'POST');
  assert.deepEqual(JSON.parse(mint.init.body as string), { repositories: ['data-lake-pipelines'], permissions: { actions: 'write', metadata: 'read' } });
  assert.deepEqual(TOKEN_PERMISSIONS, { actions: 'write', metadata: 'read' });
});

test('a token is cached per repository and re-minted when under 5 minutes remain', async () => {
  const calls = mockGitHub();
  const now = Date.now();
  await installationToken(appEnv(), 'bookchaowalit/a', now);
  await installationToken(appEnv(), 'bookchaowalit/a', now + 50 * 60_000);
  assert.equal(calls.filter((c) => c.url.endsWith('/access_tokens')).length, 1, 'still 10 min left: cached');
  await installationToken(appEnv(), 'bookchaowalit/a', now + 56 * 60_000);
  assert.equal(calls.filter((c) => c.url.endsWith('/access_tokens')).length, 2, 'under 5 min left: re-minted');
  await installationToken(appEnv(), 'bookchaowalit/b', now);
  assert.equal(calls.filter((c) => c.url.endsWith('/access_tokens')).length, 3, 'another repository gets its own token');
});

test('without the App vars the PAT is used unchanged; with them the App wins', async () => {
  let fetched = false;
  globalThis.fetch = (async () => { fetched = true; return new Response(null, { status: 500 }); }) as typeof fetch;
  assert.equal(await githubToken(appEnv({ GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined }), 'bookchaowalit/x'), patCredential);
  assert.equal(await githubToken(appEnv({ GITHUB_APP_PRIVATE_KEY: undefined }), 'bookchaowalit/x'), patCredential, 'half-configured App falls back');
  assert.equal(await githubToken(appEnv({ GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined, GITHUB_DISPATCH_TOKEN: undefined }), 'bookchaowalit/x'), undefined);
  assert.equal(fetched, false, 'the PAT path makes no App calls');
  mockGitHub();
  assert.equal(await githubToken(appEnv(), 'bookchaowalit/x'), mintedCredential);
});

test('errors carry the HTTP status and owner only, never the key, JWT or a token', async () => {
  const leaks = (err: unknown) => {
    const text = `${(err as Error).message} ${(err as Error).stack ?? ''}`;
    for (const secret of [pkcs8Pem.split('\n')[1], patCredential, mintedCredential, 'eyJ']) assert.ok(!text.includes(secret), 'no secret in error text');
  };
  mockGitHub({ owners: {} });
  await assert.rejects(installationToken(appEnv(), 'nobody/repo'), (err: Error) => {
    leaks(err);
    assert.equal(err.message, 'GitHub App installation lookup failed for owner nobody (HTTP 404)');
    return true;
  });
  mockGitHub({ mintStatus: 403 });
  await assert.rejects(installationToken(appEnv(), 'bookchaowalit/repo'), (err: Error) => {
    leaks(err);
    assert.equal(err.message, 'GitHub App token mint failed for bookchaowalit/repo (HTTP 403)');
    return true;
  });
  await assert.rejects(installationToken(appEnv({ GITHUB_APP_PRIVATE_KEY: pkcs1Pem }), 'bookchaowalit/repo'), (err: Error) => {
    leaks(err);
    assert.ok(!err.message.includes(pkcs1Pem.split('\n')[1]));
    return true;
  });
});

const marts = JOBS.find((j) => j.name === 'jobs-marts')!;

function message(body: JobEnvelope) {
  const state = { acked: false, retryDelay: undefined as number | undefined };
  const m: MessageLike<JobEnvelope> = {
    id: 'm1', body, attempts: 1, timestamp: new Date(),
    ack() { state.acked = true; },
    retry(options) { state.retryDelay = options?.delaySeconds ?? 0; },
  };
  return { m, state };
}

test('consumer dispatches and the DLQ reads runs with the App token when the App is set', async () => {
  const calls = mockGitHub();
  const job = message(jobEnvelope(marts, 'jobs-marts:x', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [job.m] }, appEnv());
  assert.equal(job.state.acked, true);
  const dispatch = calls.find((c) => c.url.endsWith('/dispatches'))!;
  assert.equal((dispatch.init.headers as Record<string, string>).authorization, `Bearer ${mintedCredential}`);
  assert.deepEqual(JSON.parse(calls.find((c) => c.url.endsWith('/access_tokens'))!.init.body as string).repositories, ['data-lake-pipelines']);

  const parked = message(jobEnvelope(marts, 'jobs-marts:y', new Date(), 'jobs-cron'));
  await handleQueue({ queue: 'jobs-dlq', messages: [parked.m] }, appEnv());
  assert.equal(parked.state.acked, true);
  const runs = calls.find((c) => c.url.includes('/runs'))!;
  assert.equal((runs.init.headers as Record<string, string>).authorization, `Bearer ${mintedCredential}`);
  assert.equal(calls.filter((c) => c.url.endsWith('/access_tokens')).length, 1, 'the DLQ read reuses the cached token');
});

test('a mint failure retries the job and logs only the safe message', async () => {
  mockGitHub({ mintStatus: 500 });
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.join(' ')); };
  try {
    const job = message(jobEnvelope(marts, 'jobs-marts:z', new Date(), 'test'));
    await handleQueue({ queue: 'jobs', messages: [job.m] }, appEnv());
    assert.equal(job.state.acked, false);
    assert.equal(job.state.retryDelay, 60);
  } finally {
    console.warn = realWarn;
  }
  assert.deepEqual(warned, ['jobs: GitHub App token mint failed for bookchaowalit/data-lake-pipelines (HTTP 500)']);
});

// A mocked GitHub that mints a distinct token per call, records which installation it was for,
// and answers 401 to any token listed in `revoked`.
function mintingGitHub(installIds: Record<string, number>) {
  const minted: { installation: number; token: string }[] = [];
  const revoked = new Set<string>();
  const used: string[] = [];
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const path = new URL(input).pathname;
    const auth = (init.headers as Record<string, string>).authorization.replace(/^Bearer /, '');
    const iss = path.startsWith('/app/') || path.endsWith('/installation') ? decode(auth.split('.')[1]).iss : null;
    if (path.endsWith('/installation')) {
      if (path.startsWith('/orgs/')) return new Response('{}', { status: 404 });
      return Response.json({ id: installIds[iss] });
    }
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (mint) {
      const token = ['fixture', 'minted', String(minted.length + 1)].join('-');
      minted.push({ installation: Number(mint[1]), token });
      return Response.json({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
    }
    used.push(auth);
    if (revoked.has(auth)) return new Response('{"message":"Bad credentials"}', { status: 401 });
    if (path.endsWith('/dispatches')) return new Response(null, { status: 204 });
    return Response.json({ total_count: 1 });
  }) as typeof fetch;
  return { minted, revoked, used };
}

test('changing the configured App (same isolate) drops the old App tokens and installation ids', async () => {
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const gh = mintingGitHub({ [appId]: 111, '654321': 222 });
  const first = await installationToken(appEnv(), 'bookchaowalit/a');
  assert.equal(gh.minted[0].installation, 111);
  // A secret update to a new App id and key, with no resetGitHubAppCache() in between.
  const second = await installationToken(appEnv({ GITHUB_APP_ID: '654321', GITHUB_APP_PRIVATE_KEY: other }), 'bookchaowalit/a');
  assert.notEqual(second, first, 'not the old App token');
  assert.equal(gh.minted[1].installation, 222, 'the installation id is looked up again for the new App');
  // A key rotation on the same App id also starts fresh.
  const third = await installationToken(appEnv({ GITHUB_APP_ID: '654321' }), 'bookchaowalit/a');
  assert.notEqual(third, second);
  assert.equal(gh.minted.length, 3);
  // The same App again is served from the cache.
  assert.equal(await installationToken(appEnv({ GITHUB_APP_ID: '654321' }), 'bookchaowalit/a'), third);
  assert.equal(gh.minted.length, 3);
});

test('a 401 drops the rejected App token, so the retry mints a new one (dispatch and DLQ read)', async () => {
  const gh = mintingGitHub({ [appId]: 111 });
  const env = appEnv();
  const first = message(jobEnvelope(marts, 'jobs-marts:r1', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [first.m] }, env);
  assert.equal(first.state.acked, true);
  const t1 = gh.minted[0].token;

  gh.revoked.add(t1);
  const rejected = message(jobEnvelope(marts, 'jobs-marts:r2', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [rejected.m] }, env);
  assert.equal(rejected.state.acked, false, 'the 401 attempt is retried');
  const retried = message(jobEnvelope(marts, 'jobs-marts:r2', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [retried.m] }, env);
  assert.equal(retried.state.acked, true, 'the retry uses a fresh token');
  const t2 = gh.minted[1].token;
  assert.deepEqual(gh.used.slice(-2), [t1, t2]);

  gh.revoked.add(t2);
  const parked = message(jobEnvelope(marts, 'jobs-marts:r3', new Date(), 'jobs-cron'));
  await handleQueue({ queue: 'jobs-dlq', messages: [parked.m] }, env);
  assert.equal(parked.state.acked, false);
  const again = message(jobEnvelope(marts, 'jobs-marts:r3', new Date(), 'jobs-cron'));
  await handleQueue({ queue: 'jobs-dlq', messages: [again.m] }, env);
  assert.equal(again.state.acked, true, 'the DLQ read also re-mints after a 401');
  assert.equal(gh.minted.length, 3);
});

test('a 401 on the PAT path changes nothing (no App calls)', async () => {
  const gh = mintingGitHub({});
  gh.revoked.add(patCredential);
  const env = appEnv({ GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined });
  const job = message(jobEnvelope(marts, 'jobs-marts:p', new Date(), 'test'));
  await handleQueue({ queue: 'jobs', messages: [job.m] }, env);
  assert.equal(job.state.acked, false);
  assert.equal(gh.minted.length, 0);
  assert.deepEqual(gh.used, [patCredential]);
});

test('a late mint of the old App never lands in the new App cache (interleaved calls)', async () => {
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const oldEnv = appEnv();
  const newEnv = appEnv({ GITHUB_APP_ID: '654321', GITHUB_APP_PRIVATE_KEY: otherKey });
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const oldToken = ['fixture', 'old', 'app'].join('-');
  const newToken = ['fixture', 'new', 'app'].join('-');
  let newMints = 0;
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const path = new URL(input).pathname;
    const jwt = (init.headers as Record<string, string>).authorization.replace(/^Bearer /, '');
    const isOld = decode(jwt.split('.')[1]).iss === appId;
    if (path.startsWith('/orgs/')) return new Response('{}', { status: 404 });
    if (path.startsWith('/users/')) {
      if (isOld) await oldGate; // the old App's lookup answers only after the new App is done
      return Response.json({ id: isOld ? 111 : 222 });
    }
    if (isOld) assert.equal(path, '/app/installations/111/access_tokens', 'the old App uses its own installation id');
    else { newMints++; assert.equal(path, '/app/installations/222/access_tokens', 'the new App never gets the old id'); }
    return Response.json({ token: isOld ? oldToken : newToken, expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
  }) as typeof fetch;

  const late = installationToken(oldEnv, 'bookchaowalit/a'); // started before the secret update
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await installationToken(newEnv, 'bookchaowalit/a'), newToken);
  releaseOld();
  assert.equal(await late, oldToken, 'the old call still finishes with its own App');
  assert.equal(await installationToken(newEnv, 'bookchaowalit/a'), newToken, 'the new App cache was not overwritten');
  assert.equal(await installationToken(newEnv, 'bookchaowalit/b'), newToken);
  assert.equal(newMints, 2, 'repo a served from the new cache; b minted with installation 222');
});
