import * as z from 'zod';
import { config } from '../config.js';
import { googleApis, googleErrorMessage } from '../google.js';
import { formatLocal, localToUtc } from '../time.js';

export const readOnly = { readOnlyHint: true, openWorldHint: true };
export const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
export const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

export const courseId = z.string().describe('The class id from list_classes.');
export const driveFileIds = z
  .array(z.string())
  .default([])
  .describe('Google Drive file ids to attach, from find_school_drive_files, upload_to_school_drive or create_school_google_doc.');
export const links = z.array(z.string().url()).default([]).describe('Web links to attach (YouTube, Google Forms, websites).');
export const topicId = z.string().optional().describe('Topic id from list_topics or create_topic, to file it under a topic.');
export const state = z
  .enum(['DRAFT', 'PUBLISHED'])
  .default('DRAFT')
  .describe(
    'DRAFT saves it for the teacher to check and post from Classroom. Use PUBLISHED only when the teacher has clearly asked for it to go out to students now.',
  );
export const scheduleFor = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  .optional()
  .describe('Post automatically at this local time, "YYYY-MM-DD HH:MM". Leave state as DRAFT when scheduling.');
export const studentIds = z
  .array(z.string())
  .default([])
  .describe('Only these students (userIds from list_people) see it. Leave empty for the whole class.');
export const dueDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD');
export const dueTime = z.string().regex(/^\d{2}:\d{2}$/).describe('HH:MM, used with dueDate.');

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });

export function tool(handler) {
  // The SDK calls tools that take no input with (extra) alone, and others with (args, extra).
  return async (...params) => {
    const extra = params.at(-1);
    const args = params.length > 1 ? params[0] : {};
    try {
      return ok(await handler(args, googleApis(extra.authInfo)));
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: googleErrorMessage(error) }] };
    }
  };
}

export const timeZone = () => config().timeZone;

export function scheduledTime(when) {
  if (!when) return undefined;
  const [date, time] = when.split(' ');
  return localToUtc(date, time, timeZone()).toISOString();
}

export function materials(fileIds, urls, shareMode) {
  return [
    ...fileIds.map((id) => ({ driveFile: { driveFile: { id }, ...(shareMode && { shareMode }) } })),
    ...urls.map((url) => ({ link: { url } })),
  ];
}

export function assignees(ids) {
  return ids.length
    ? { assigneeMode: 'INDIVIDUAL_STUDENTS', individualStudentsOptions: { studentIds: ids } }
    : { assigneeMode: 'ALL_STUDENTS' };
}

export function postResult(post) {
  return {
    id: post.id,
    state: post.state,
    scheduledFor: post.scheduledTime ? formatLocal(new Date(post.scheduledTime), timeZone()) : undefined,
    link: post.alternateLink,
  };
}

// Follows nextPageToken until `limit` items are collected.
export async function listAll(fetchPage, key, limit = Infinity) {
  const items = [];
  let pageToken;
  do {
    const { data } = await fetchPage({ pageToken, pageSize: Math.min(100, limit - items.length) });
    items.push(...(data[key] ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken && items.length < limit);
  return items;
}

// Keeps the defined fields, and the update mask that names them.
export function patchOf(fields) {
  const requestBody = {};
  const mask = [];
  for (const [maskName, [name, value]] of Object.entries(fields)) {
    if (value === undefined) continue;
    requestBody[name] = value;
    mask.push(maskName);
  }
  if (!mask.length) throw new Error('Nothing to change: give at least one field to update.');
  return { requestBody, updateMask: mask.join(',') };
}
