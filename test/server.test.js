import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const PORT = 3999;
const BASE = `http://localhost:${PORT}`;
Object.assign(process.env, {
  BASE_URL: BASE,
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  TOKEN_SECRET: 'x'.repeat(40),
  TIMEZONE: 'Europe/London',
  ALLOWED_EMAILS: 'teacher@school.example',
});

const { default: app } = await import('../src/index.js');
const { seal, fingerprint } = await import('../src/seal.js');
const { classroomDue, localToUtc } = await import('../src/time.js');
const { patchOf } = await import('../src/tools/shared.js');

let server;
before(() => new Promise((resolve) => (server = app.listen(PORT, resolve))));
after(() => new Promise((resolve) => server.close(resolve)));

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

async function registerClient() {
  const res = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

test('advertises protected resource and authorization server metadata', async () => {
  const resource = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(resource.resource, `${BASE}/mcp`);
  const metadata = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.equal(metadata.registration_endpoint, `${BASE}/register`);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
});

test('rejects MCP calls without a token and points at the metadata', async () => {
  const res = await fetch(`${BASE}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /resource_metadata=".*oauth-protected-resource\/mcp"/);
});

test('authorize hands the sign-in to Google', async () => {
  const client = await registerClient();
  const url = new URL(`${BASE}/authorize`);
  url.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
    state: 'abc',
  });
  const res = await fetch(url, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const google = new URL(res.headers.get('location'));
  assert.equal(google.host, 'accounts.google.com');
  assert.equal(google.searchParams.get('redirect_uri'), `${BASE}/oauth/google/callback`);
  assert.equal(google.searchParams.get('access_type'), 'offline');
  assert.match(google.searchParams.get('scope'), /classroom\.coursework\.students/);
});

test('code exchange checks PKCE, then the token lists the tools', async () => {
  const client = await registerClient();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const code = await seal(
    'code',
    {
      cid: fingerprint(client.client_id),
      redirectUri: REDIRECT,
      codeChallenge: challenge,
      email: 'teacher@school.example',
      grt: 'fake-google-refresh-token',
    },
    300,
  );
  const exchange = (code_verifier) =>
    fetch(`${BASE}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier, redirect_uri: REDIRECT }),
    });

  assert.equal((await exchange('wrong-verifier-'.repeat(3))).status, 400);
  const res = await exchange(verifier);
  assert.equal(res.status, 200);
  const tokens = await res.json();

  const refreshed = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }),
  });
  assert.equal(refreshed.status, 200);

  const mcp = new Client({ name: 'test', version: '1.0.0' });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'create_assignment',
    'create_class',
    'create_material',
    'create_question',
    'create_school_google_doc',
    'create_topic',
    'delete_post',
    'delete_topic',
    'find_school_drive_files',
    'grade_submissions',
    'invite_people',
    'list_classes',
    'list_classwork',
    'list_people',
    'list_school_drive_folder',
    'list_submissions',
    'list_topics',
    'post_announcement',
    'remove_person',
    'rename_topic',
    'return_submissions',
    'update_class',
    'update_post',
    'upload_to_school_drive',
  ]);
  const destructive = tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort();
  assert.deepEqual(destructive, ['delete_post', 'delete_topic', 'remove_person']);

  // The fake Google token gets as far as Google, so the sign-in reached the tool.
  for (const [name, args] of [
    ['list_classes', undefined],
    ['list_topics', { courseId: '1' }],
    ['create_topic', { courseId: '1', name: 'Waves' }],
    ['update_post', { courseId: '1', kind: 'assignment', id: '2', dueDate: '2026-11-20', maxPoints: 20 }],
    ['delete_post', { courseId: '1', kind: 'material', id: '2' }],
  ]) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /authInfo|Not signed in/);
  }
  await mcp.close();
});

test('a token minted for another client is refused', async () => {
  const [a, b] = [await registerClient(), await registerClient()];
  const refresh = await seal('refresh', { cid: fingerprint(a.client_id), email: 'x', grt: 'y' }, 60);
  const res = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: b.client_id, refresh_token: refresh }),
  });
  assert.equal(res.status, 400);
});

test('local due times convert to UTC across daylight saving', () => {
  assert.equal(localToUtc('2026-01-15', '09:00', 'Europe/London').toISOString(), '2026-01-15T09:00:00.000Z');
  assert.equal(localToUtc('2026-06-15', '09:00', 'Europe/London').toISOString(), '2026-06-15T08:00:00.000Z');
  assert.deepEqual(classroomDue('2026-06-15', '00:30', 'Europe/London'), {
    dueDate: { year: 2026, month: 6, day: 14 },
    dueTime: { hours: 23, minutes: 30 },
  });
});

test('updates send only the fields given, with a matching mask', () => {
  assert.deepEqual(patchOf({ title: ['title', 'New'], max_points: ['maxPoints', undefined], topic_id: ['topicId', null] }), {
    requestBody: { title: 'New', topicId: null },
    updateMask: 'title,topic_id',
  });
  assert.throws(() => patchOf({ title: ['title', undefined] }), /Nothing to change/);
});
