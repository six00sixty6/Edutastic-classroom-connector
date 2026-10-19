// Edutastic Plans sends a lesson's homework here and it lands as a draft
// assignment in Classroom. Plans links once through Google sign-in and keeps the
// link key inside its encrypted workspace. Like every other token this server
// hands out, the key is sealed (see seal.js), so no database is needed.
import express from 'express';
import * as z from 'zod';
import { config } from './config.js';
import { googleApis, googleSignInUrl } from './google.js';
import { fingerprint, seal, unseal } from './seal.js';
import { classroomDue } from './time.js';
import { listAll, materials, timeZone } from './tools/shared.js';

const PENDING_TTL = 10 * 60;
const REPLAY_MS = 10 * 60 * 1000;

export const plansRouter = express.Router();

const fail = (res, status, error, message) => res.status(status).json({ error, message });

function allowedReturnUrl(value) {
  try {
    const url = new URL(value);
    return config().plansOrigins.includes(url.origin) ? url : null;
  } catch {
    return null;
  }
}

// Results go in the fragment, so the link key never reaches a server log.
export function redirectToPlans(res, pending, params) {
  const url = new URL(pending.returnTo);
  url.hash = new URLSearchParams({ ...params, state: pending.state }).toString();
  res.redirect(url.href);
}

// Called by googleCallback once Google has checked the teacher's account.
export async function plansLinked(res, pending, { email, grt }) {
  const linkKey = await seal('plans-link', { email, grt });
  redirectToPlans(res, pending, { link_key: linkKey, email });
}

plansRouter.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && config().plansOrigins.includes(origin)) {
    res.set({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Max-Age': '600',
    });
  }
  res.vary('Origin');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

plansRouter.get('/link', async (req, res) => {
  const returnTo = typeof req.query.return_to === 'string' && allowedReturnUrl(req.query.return_to);
  const { state } = req.query;
  if (!returnTo || typeof state !== 'string' || !/^[\w-]{16,512}$/.test(state)) {
    res.status(400).type('text').send('This link must come from Edutastic Plans. Start linking again from Plans → Settings.');
    return;
  }
  const pending = await seal('plans-pending', { returnTo: returnTo.href, state }, PENDING_TTL);
  res.redirect(googleSignInUrl(pending));
});

async function linked(req, res, next) {
  const [scheme, key] = (req.get('authorization') ?? '').split(' ');
  const link = scheme?.toLowerCase() === 'bearer' ? await unseal('plans-link', key) : null;
  if (!link) {
    fail(res, 401, 'relink', 'Link Google Classroom again in Plans → Settings.');
    return;
  }
  if (!config().allowedEmails.includes(link.email)) {
    fail(res, 403, 'forbidden', `${link.email} is not allowed to use this connector.`);
    return;
  }
  req.link = { id: fingerprint(link.grt), ...googleApis({ extra: { googleRefreshToken: link.grt } }) };
  next();
}

function googleFailure(res, error) {
  const data = error?.response?.data;
  const scopes = /insufficient (authentication )?scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(JSON.stringify(data ?? ''));
  if (data?.error === 'invalid_grant' || error?.response?.status === 401 || scopes) {
    fail(res, 401, 'relink', 'Google sign-in has expired. Reconnect Google Classroom in Plans → Settings.');
    return;
  }
  console.error('Plans request to Google failed', error);
  fail(res, 502, 'google_error', data?.error?.message ?? 'Google Classroom refused the request.');
}

plansRouter.get('/classes', linked, async (req, res) => {
  try {
    const courses = await listAll(
      (page) => req.link.classroom.courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], ...page }),
      'courses',
    );
    res.json({
      classes: courses.map((course) => ({ id: course.id, name: course.name, section: course.section, link: course.alternateLink })),
    });
  } catch (error) {
    googleFailure(res, error);
  }
});

// Plans may send a cleared field as "" or null; treat that as left out.
const optional = (schema) => z.preprocess((value) => (value === '' || value === null ? undefined : value), schema.optional());
const realDate = (date) => !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);

const homeworkInput = z
  .object({
    courseId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(200),
    instructions: optional(z.string().max(30_000)),
    dueDate: optional(z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate, 'Not a real date')),
    dueTime: optional(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)),
    links: optional(z.array(z.url({ protocol: /^https$/ })).max(20)),
    topicName: optional(z.string().trim().max(100)),
    requestId: optional(z.string().max(100)),
  })
  .refine((input) => !input.dueTime || input.dueDate, { message: 'Needs a dueDate too', path: ['dueTime'] });

// Best effort against a double click: it usually reaches the same warm instance.
const recent = new Map();
export function once(key, create) {
  const now = Date.now();
  for (const [oldKey, entry] of recent) if (entry.at < now - REPLAY_MS) recent.delete(oldKey);
  if (!key) return create();
  if (!recent.has(key)) {
    const promise = create();
    recent.set(key, { at: now, promise });
    promise.catch(() => recent.delete(key));
  }
  return recent.get(key).promise;
}

async function topicIdFor(classroom, courseId, name) {
  const topics = await listAll((page) => classroom.courses.topics.list({ courseId, ...page }), 'topic');
  const match = topics.find((topic) => topic.name.trim().toLowerCase() === name.toLowerCase());
  if (match) return match.topicId;
  const { data } = await classroom.courses.topics.create({ courseId, requestBody: { name } });
  return data.topicId;
}

export async function createDraft(classroom, input) {
  const topicId = input.topicName ? await topicIdFor(classroom, input.courseId, input.topicName) : undefined;
  const { data } = await classroom.courses.courseWork.create({
    courseId: input.courseId,
    requestBody: {
      title: input.title,
      description: input.instructions,
      workType: 'ASSIGNMENT',
      state: 'DRAFT',
      materials: materials([], input.links ?? []),
      ...(input.dueDate && classroomDue(input.dueDate, input.dueTime ?? '23:59', timeZone())),
      topicId,
    },
  });
  return { id: data.id, state: data.state, title: data.title, link: await draftLink(classroom, input.courseId, data) };
}

const httpsUrl = (url) => (typeof url === 'string' && url.startsWith('https://') ? url : undefined);

// Google often leaves alternateLink off a new draft. The draft exists by now, so a
// failed lookup falls through to the next link rather than failing the request.
async function draftLink(classroom, courseId, work) {
  const lookups = [
    async () => work.alternateLink,
    async () => (await classroom.courses.courseWork.get({ courseId, id: work.id })).data.alternateLink,
    async () => (await classroom.courses.get({ id: courseId })).data.alternateLink,
  ];
  for (const lookup of lookups) {
    const link = httpsUrl(await lookup().catch(() => undefined));
    if (link) return link;
  }
  return 'https://classroom.google.com/';
}

plansRouter.post('/homework', linked, express.json({ limit: '256kb' }), async (req, res) => {
  const parsed = homeworkInput.safeParse(req.body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail(res, 400, 'invalid_request', `${issue.path.join('.') || 'body'}: ${issue.message}`);
    return;
  }
  const input = parsed.data;
  try {
    const key = input.requestId && `${req.link.id}:${input.requestId}`;
    res.status(201).json(await once(key, () => createDraft(req.link.classroom, input)));
  } catch (error) {
    googleFailure(res, error);
  }
});

plansRouter.use((error, _req, res, _next) => {
  if (error.type?.startsWith('entity.') || (error.status >= 400 && error.status < 500)) {
    fail(res, 400, 'invalid_request', 'The request body must be JSON, up to 256 KB.');
    return;
  }
  console.error('Plans request failed', error);
  fail(res, 500, 'server_error', 'Something went wrong in the connector.');
});
