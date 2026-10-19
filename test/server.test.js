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
const { seal, unseal, fingerprint } = await import('../src/seal.js');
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

const PLANS = 'https://plan.edutastic.org';
const plansKey = (email = 'teacher@school.example') => seal('plans-link', { email, grt: 'fake-google-refresh-token' });
const plansFetch = async (path, { key, ...init } = {}) =>
  fetch(`${BASE}/plans${path}`, {
    ...init,
    headers: { origin: PLANS, 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }), ...init.headers },
  });

test('plans linking only returns to Plans, and hands the sign-in to Google', async () => {
  const link = (returnTo, state = 'a'.repeat(22)) =>
    fetch(`${BASE}/plans/link?${new URLSearchParams({ return_to: returnTo, state })}`, { redirect: 'manual' });
  assert.equal((await link('https://evil.example/settings')).status, 400);
  assert.equal((await link(`${PLANS}/settings`, 'short')).status, 400);

  const res = await link(`${PLANS}/settings/classroom-linked`);
  assert.equal(res.status, 302);
  const google = new URL(res.headers.get('location'));
  assert.equal(google.host, 'accounts.google.com');
  assert.equal(google.searchParams.get('redirect_uri'), `${BASE}/oauth/google/callback`);

  // Turning Google down sends Plans an error in the fragment, with its state.
  const back = await fetch(`${BASE}/oauth/google/callback?${new URLSearchParams({ state: google.searchParams.get('state'), error: 'access_denied' })}`, {
    redirect: 'manual',
  });
  const plans = new URL(back.headers.get('location'));
  assert.equal(plans.origin + plans.pathname, `${PLANS}/settings/classroom-linked`);
  assert.equal(plans.search, '');
  const fragment = new URLSearchParams(plans.hash.slice(1));
  assert.equal(fragment.get('error'), 'access_denied');
  assert.equal(fragment.get('state'), 'a'.repeat(22));
});

test('plans endpoints allow the Plans origin only', async () => {
  const preflight = (origin) =>
    fetch(`${BASE}/plans/homework`, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' },
    });
  const ok = await preflight(PLANS);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), PLANS);
  assert.match(ok.headers.get('access-control-allow-headers'), /authorization/);
  assert.equal((await preflight('https://evil.example')).headers.get('access-control-allow-origin'), null);
});

test('plans endpoints need a link key for an allowed account', async () => {
  const claudeToken = await seal('access', { cid: 'x', email: 'teacher@school.example', grt: 'y' }, 60);
  for (const key of [undefined, 'nonsense', claudeToken]) {
    const res = await plansFetch('/classes', { key });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'relink');
  }
  const res = await plansFetch('/classes', { key: await plansKey('someone@else.example') });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'forbidden');
});

test('homework is checked before anything reaches Google', async () => {
  const key = await plansKey();
  const send = async (body) => {
    const res = await plansFetch('/homework', { key, method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const valid = { courseId: '1', title: 'Homework: Binary addition' };
  for (const [body, field] of [
    ['{not json', 'body'],
    [{ title: 'x' }, 'courseId'],
    [{ ...valid, title: ' ' }, 'title'],
    [{ ...valid, dueDate: '2026-02-30' }, 'dueDate'],
    [{ ...valid, dueTime: '08:30' }, 'dueTime'],
    [{ ...valid, dueDate: '2026-10-23', dueTime: '25:00' }, 'dueTime'],
    [{ ...valid, links: ['http://example.com'] }, 'links'],
  ]) {
    const [status, json] = await send(body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(json.error, 'invalid_request');
    if (field !== 'body') assert.match(json.message, new RegExp(`^${field}`));
  }
});

test('a lapsed Google sign-in asks Plans to relink', async () => {
  // The fake refresh token reaches Google, which refuses it.
  const key = await plansKey();
  const classes = await plansFetch('/classes', { key });
  assert.equal(classes.status, 401);
  assert.equal((await classes.json()).error, 'relink');
  const homework = await plansFetch('/homework', {
    key,
    method: 'POST',
    body: JSON.stringify({ courseId: '1', title: 'Homework', instructions: '', dueDate: '2026-10-23', dueTime: '08:30', topicName: null }),
  });
  assert.equal(homework.status, 401);
});

test('a successful link hands Plans a key that opens the plans endpoints', async () => {
  const { plansLinked } = await import('../src/plans.js');
  let location;
  const pending = { kind: 'plans-pending', returnTo: `${PLANS}/settings/classroom-linked`, state: 's'.repeat(22) };
  await plansLinked({ redirect: (url) => (location = url) }, pending, { email: 'teacher@school.example', grt: 'g' });
  const url = new URL(location);
  const fragment = new URLSearchParams(url.hash.slice(1));
  assert.equal(url.search, '');
  assert.equal(fragment.get('email'), 'teacher@school.example');
  assert.equal(fragment.get('state'), 's'.repeat(22));
  assert.notEqual((await plansFetch('/classes', { key: fragment.get('link_key') })).status, 403);
  assert.deepEqual(await unseal('plans-link', fragment.get('link_key')).then(({ email, grt }) => ({ email, grt })), {
    email: 'teacher@school.example',
    grt: 'g',
  });
});

test('homework becomes a draft assignment, filed under an existing or new topic', async () => {
  const { createDraft } = await import('../src/plans.js');
  const calls = [];
  const classroom = {
    courses: {
      topics: {
        list: async () => ({ data: { topic: [{ topicId: 't1', name: 'Data Representation ' }] } }),
        create: async (request) => (calls.push(['topic', request]), { data: { topicId: 't2' } }),
      },
      courseWork: {
        create: async (request) => (
          calls.push(['work', request]),
          { data: { id: 'w1', state: 'DRAFT', alternateLink: 'https://classroom.google.com/x', title: request.requestBody.title } }
        ),
      },
    },
  };
  const result = await createDraft(classroom, {
    courseId: 'c1',
    title: 'Homework: Binary',
    instructions: 'Do page 4',
    dueDate: '2026-10-23',
    dueTime: '08:30',
    links: ['https://example.com/sheet'],
    topicName: 'data representation',
  });
  assert.deepEqual(result, { id: 'w1', state: 'DRAFT', title: 'Homework: Binary', link: 'https://classroom.google.com/x' });
  assert.deepEqual(calls, [
    [
      'work',
      {
        courseId: 'c1',
        requestBody: {
          title: 'Homework: Binary',
          description: 'Do page 4',
          workType: 'ASSIGNMENT',
          state: 'DRAFT',
          materials: [{ link: { url: 'https://example.com/sheet' } }],
          dueDate: { year: 2026, month: 10, day: 23 },
          dueTime: { hours: 7, minutes: 30 },
          topicId: 't1',
        },
      },
    ],
  ]);

  calls.length = 0;
  await createDraft(classroom, { courseId: 'c1', title: 'Homework', topicName: 'Algorithms' });
  assert.deepEqual(calls[0], ['topic', { courseId: 'c1', requestBody: { name: 'Algorithms' } }]);
  assert.equal(calls[1][1].requestBody.topicId, 't2');
  assert.equal(calls[1][1].requestBody.dueDate, undefined);
});

test('a draft without a link gets the coursework link, else the class link', async () => {
  const { createDraft } = await import('../src/plans.js');
  const fake = ({ workLink, courseLink, getFails }) => ({
    courses: {
      get: async () => ({ data: { alternateLink: courseLink } }),
      courseWork: {
        create: async () => ({ data: { id: 'w1', state: 'DRAFT', title: 'H' } }),
        get: async () => {
          if (getFails) throw new Error('not yet');
          return { data: { alternateLink: workLink } };
        },
      },
    },
  });
  const link = async (options) => (await createDraft(fake(options), { courseId: 'c1', title: 'H' })).link;
  assert.equal(await link({ workLink: 'https://classroom.google.com/c/1/a/2/details' }), 'https://classroom.google.com/c/1/a/2/details');
  assert.equal(await link({ getFails: true, courseLink: 'https://classroom.google.com/c/1' }), 'https://classroom.google.com/c/1');
  assert.equal(await link({ workLink: 'http://insecure.example', courseLink: 'https://classroom.google.com/c/1' }), 'https://classroom.google.com/c/1');
  assert.equal(await link({ getFails: true }), 'https://classroom.google.com/');
});

test('a repeated requestId replays the first full response', async () => {
  const { once } = await import('../src/plans.js');
  let created = 0;
  const create = async () => ({ id: `w${++created}`, state: 'DRAFT', title: 'H', link: 'https://classroom.google.com/x' });
  const [first, second] = await Promise.all([once('link:req-1', create), once('link:req-1', create)]);
  const later = await once('link:req-1', create);
  assert.equal(created, 1);
  assert.deepEqual(second, first);
  assert.deepEqual(later, { id: 'w1', state: 'DRAFT', title: 'H', link: 'https://classroom.google.com/x' });
  await once('link:req-2', create);
  assert.equal(created, 2);
});
