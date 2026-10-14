import { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { config } from './config.js';
import { googleApis, googleErrorMessage } from './google.js';
import { classroomDue, formatClassroomDue, formatLocal, localToUtc } from './time.js';

const GOOGLE_TYPES = {
  document: 'application/vnd.google-apps.document',
  presentation: 'application/vnd.google-apps.presentation',
  spreadsheet: 'application/vnd.google-apps.spreadsheet',
};

const UPLOAD_TYPES = {
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', GOOGLE_TYPES.document],
  doc: ['application/msword', GOOGLE_TYPES.document],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', GOOGLE_TYPES.presentation],
  ppt: ['application/vnd.ms-powerpoint', GOOGLE_TYPES.presentation],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', GOOGLE_TYPES.spreadsheet],
  xls: ['application/vnd.ms-excel', GOOGLE_TYPES.spreadsheet],
  csv: ['text/csv', GOOGLE_TYPES.spreadsheet],
  pdf: ['application/pdf'],
  txt: ['text/plain', GOOGLE_TYPES.document],
  html: ['text/html', GOOGLE_TYPES.document],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
};

const DRIVE_FIELDS = 'id, name, mimeType, modifiedTime, webViewLink';

const courseId = z.string().describe('The class id from list_classes.');
const driveFileIds = z
  .array(z.string())
  .default([])
  .describe('Google Drive file ids to attach, from find_school_drive_files, upload_to_school_drive or create_school_google_doc.');
const links = z.array(z.string().url()).default([]).describe('Web links to attach.');
const topicId = z.string().optional().describe('Topic id from list_topics, to file it under a topic.');
const state = z
  .enum(['DRAFT', 'PUBLISHED'])
  .default('DRAFT')
  .describe(
    'DRAFT saves it for the teacher to check and post from Classroom. Use PUBLISHED only when the teacher has clearly asked for it to go out to students now.',
  );
const scheduleFor = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  .optional()
  .describe('Post automatically at this local time, "YYYY-MM-DD HH:MM". Leave state as DRAFT when scheduling.');

const escapeQuery = (text) => text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });

function tool(handler) {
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

function scheduledTime(when) {
  if (!when) return undefined;
  const [date, time] = when.split(' ');
  return localToUtc(date, time, config().timeZone).toISOString();
}

function materials(fileIds, urls, shareMode) {
  return [
    ...fileIds.map((id) => ({ driveFile: { driveFile: { id }, ...(shareMode && { shareMode }) } })),
    ...urls.map((url) => ({ link: { url } })),
  ];
}

function postResult(post) {
  return {
    id: post.id,
    state: post.state,
    scheduledFor: post.scheduledTime ? formatLocal(new Date(post.scheduledTime), config().timeZone) : undefined,
    link: post.alternateLink,
  };
}

async function uploadToDrive(drive, { name, mimeType, convertTo, body, folderId }) {
  const { data } = await drive.files.create({
    requestBody: { name, ...(convertTo && { mimeType: convertTo }), ...(folderId && { parents: [folderId] }) },
    media: { mimeType, body: Readable.from(body) },
    fields: DRIVE_FIELDS,
    supportsAllDrives: true,
  });
  return data;
}

export function createServer() {
  const server = new McpServer(
    { name: 'google-classroom', version: '1.0.0' },
    {
      instructions:
        "This connector is signed in to the teacher's school Google account. For any file to post to Google Classroom, use this connector's school Drive tools, not another Google Drive connector, which may be a personal account whose files Classroom can't attach.",
    },
  );
  const readOnly = { readOnlyHint: true, openWorldHint: true };
  const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

  server.registerTool(
    'list_classes',
    {
      title: 'List my classes',
      description: 'Lists the active Google Classroom classes the signed-in teacher teaches.',
      annotations: readOnly,
    },
    tool(async (_args, { classroom }) => {
      const courses = [];
      let pageToken;
      do {
        const { data } = await classroom.courses.list({
          teacherId: 'me',
          courseStates: ['ACTIVE'],
          pageSize: 100,
          pageToken,
        });
        courses.push(...(data.courses ?? []));
        pageToken = data.nextPageToken;
      } while (pageToken);
      return courses.map((course) => ({
        id: course.id,
        name: course.name,
        section: course.section,
        room: course.room,
        link: course.alternateLink,
      }));
    }),
  );

  server.registerTool(
    'list_topics',
    {
      title: 'List topics in a class',
      description: 'Lists the Classwork topics in a class.',
      inputSchema: { courseId },
      annotations: readOnly,
    },
    tool(async ({ courseId }, { classroom }) => {
      const { data } = await classroom.courses.topics.list({ courseId, pageSize: 100 });
      return (data.topic ?? []).map((topic) => ({ topicId: topic.topicId, name: topic.name }));
    }),
  );

  server.registerTool(
    'list_classwork',
    {
      title: 'List assignments in a class',
      description:
        'Lists recent assignments in a class, drafts included. editableByConnector is false for ones made by hand in Classroom, which this connector cannot change.',
      inputSchema: { courseId, limit: z.number().int().min(1).max(50).default(15) },
      annotations: readOnly,
    },
    tool(async ({ courseId, limit }, { classroom }) => {
      const { data } = await classroom.courses.courseWork.list({
        courseId,
        courseWorkStates: ['PUBLISHED', 'DRAFT'],
        orderBy: 'updateTime desc',
        pageSize: limit,
      });
      return (data.courseWork ?? []).map((work) => ({
        id: work.id,
        title: work.title,
        state: work.state,
        due: formatClassroomDue(work.dueDate, work.dueTime, config().timeZone),
        maxPoints: work.maxPoints,
        topicId: work.topicId,
        editableByConnector: Boolean(work.associatedWithDeveloper),
        link: work.alternateLink,
      }));
    }),
  );

  server.registerTool(
    'find_school_drive_files',
    {
      title: 'Find files in school Google Drive',
      description:
        "Searches the teacher's school (work) Google Drive, the one linked to Classroom, by file name, newest first. Leave the query empty to see recently changed files.",
      inputSchema: {
        query: z.string().default('').describe('Part of the file name.'),
        limit: z.number().int().min(1).max(50).default(15),
      },
      annotations: readOnly,
    },
    tool(async ({ query, limit }, { drive }) => {
      const filters = ['trashed = false', "mimeType != 'application/vnd.google-apps.folder'"];
      if (query.trim()) filters.push(`name contains '${escapeQuery(query.trim())}'`);
      const { data } = await drive.files.list({
        q: filters.join(' and '),
        orderBy: 'modifiedTime desc',
        pageSize: limit,
        fields: `files(${DRIVE_FIELDS})`,
        corpora: 'allDrives',
        includeItemsFromAllDrives: true,
        supportsAllDrives: true,
      });
      return data.files ?? [];
    }),
  );

  server.registerTool(
    'list_school_drive_folder',
    {
      title: 'List a school Google Drive folder',
      description:
        "Lists the files in a folder of the teacher's school (work) Google Drive, the one linked to Classroom, found by folder name (e.g. \"Year 10 Waves\"). If several folders share the name, each is listed.",
      inputSchema: {
        folderName: z.string().describe('The folder name, or part of it.'),
        limit: z.number().int().min(1).max(100).default(50),
      },
      annotations: readOnly,
    },
    tool(async ({ folderName, limit }, { drive }) => {
      const listOptions = { corpora: 'allDrives', includeItemsFromAllDrives: true, supportsAllDrives: true };
      const { data } = await drive.files.list({
        q: `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains '${escapeQuery(folderName)}'`,
        orderBy: 'modifiedTime desc',
        pageSize: 5,
        fields: 'files(id, name, webViewLink)',
        ...listOptions,
      });
      if (!data.files?.length) throw new Error(`No Drive folder called "${folderName}". Check the name in drive.google.com.`);
      return Promise.all(
        data.files.map(async (folder) => {
          const { data: contents } = await drive.files.list({
            q: `'${folder.id}' in parents and trashed = false`,
            orderBy: 'folder, name',
            pageSize: limit,
            fields: `files(${DRIVE_FIELDS})`,
            ...listOptions,
          });
          return { folder: folder.name, folderId: folder.id, link: folder.webViewLink, files: contents.files ?? [] };
        }),
      );
    }),
  );

  server.registerTool(
    'upload_to_school_drive',
    {
      title: 'Upload a file to school Google Drive',
      description:
        'Uploads a file (for example a .docx, .pptx or .pdf made in this chat) to the teacher\'s school (work) Google Drive, ready to attach. Pass the file as base64. Up to about 3 MB.',
      inputSchema: {
        fileName: z.string().describe('File name with extension, e.g. "Waves worksheet.docx".'),
        contentBase64: z.string().describe('The file contents, base64-encoded.'),
        convertToGoogleFormat: z
          .boolean()
          .default(false)
          .describe('Turn Word, PowerPoint and Excel files into Google Docs, Slides and Sheets.'),
        folderId: z.string().optional().describe('Drive folder id to put it in.'),
      },
      annotations: writes,
    },
    tool(async ({ fileName, contentBase64, convertToGoogleFormat, folderId }, { drive }) => {
      const extension = fileName.split('.').pop().toLowerCase();
      const [mimeType = 'application/octet-stream', googleType] = UPLOAD_TYPES[extension] ?? [];
      const body = Buffer.from(contentBase64, 'base64');
      if (!body.length) throw new Error('The file is empty or not valid base64.');
      return uploadToDrive(drive, {
        name: convertToGoogleFormat && googleType ? fileName.replace(/\.[^.]+$/, '') : fileName,
        mimeType,
        convertTo: convertToGoogleFormat ? googleType : undefined,
        body,
        folderId,
      });
    }),
  );

  server.registerTool(
    'create_school_google_doc',
    {
      title: 'Create a Google Doc in school Drive',
      description:
        "Creates a Google Doc in the teacher's work Drive from HTML (headings, paragraphs, lists, tables, bold). Good for worksheets and instructions written in this chat.",
      inputSchema: {
        title: z.string(),
        html: z.string().describe('The document body as HTML.'),
        folderId: z.string().optional().describe('Drive folder id to put it in.'),
      },
      annotations: writes,
    },
    tool(async ({ title, html, folderId }, { drive }) =>
      uploadToDrive(drive, {
        name: title,
        mimeType: 'text/html',
        convertTo: GOOGLE_TYPES.document,
        body: Buffer.from(`<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`),
        folderId,
      }),
    ),
  );

  server.registerTool(
    'post_announcement',
    {
      title: 'Post an announcement',
      description: "Posts to a class's Stream, optionally with Drive files or links attached.",
      inputSchema: { courseId, text: z.string(), driveFileIds, links, state, scheduleFor },
      annotations: writes,
    },
    tool(async ({ courseId, text, driveFileIds, links, state, scheduleFor }, { classroom }) => {
      const { data } = await classroom.courses.announcements.create({
        courseId,
        requestBody: {
          text,
          materials: materials(driveFileIds, links),
          state,
          scheduledTime: scheduledTime(scheduleFor),
        },
      });
      return postResult(data);
    }),
  );

  server.registerTool(
    'create_assignment',
    {
      title: 'Create an assignment',
      description: `Creates an assignment in a class's Classwork. Due dates and times are in ${config().timeZone}.`,
      inputSchema: {
        courseId,
        title: z.string(),
        instructions: z.string().optional(),
        driveFileIds,
        studentCopy: z
          .boolean()
          .default(false)
          .describe('Give each student their own editable copy of the Drive files instead of view-only.'),
        links,
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD'),
        dueTime: z.string().regex(/^\d{2}:\d{2}$/).default('23:59').describe('HH:MM, used with dueDate.'),
        maxPoints: z.number().min(0).optional().describe('Leave out for an ungraded assignment.'),
        topicId,
        state,
        scheduleFor,
      },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      const { data } = await classroom.courses.courseWork.create({
        courseId: args.courseId,
        requestBody: {
          title: args.title,
          description: args.instructions,
          workType: 'ASSIGNMENT',
          materials: materials(args.driveFileIds, args.links, args.studentCopy ? 'STUDENT_COPY' : 'VIEW'),
          ...(args.dueDate && classroomDue(args.dueDate, args.dueTime, config().timeZone)),
          maxPoints: args.maxPoints,
          topicId: args.topicId,
          state: args.state,
          scheduledTime: scheduledTime(args.scheduleFor),
        },
      });
      return {
        ...postResult(data),
        due: formatClassroomDue(data.dueDate, data.dueTime, config().timeZone),
      };
    }),
  );

  server.registerTool(
    'create_material',
    {
      title: 'Share a material',
      description: "Adds a material (resources with no work to hand in) to a class's Classwork.",
      inputSchema: {
        courseId,
        title: z.string(),
        description: z.string().optional(),
        driveFileIds,
        links,
        topicId,
        state,
        scheduleFor,
      },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      const { data } = await classroom.courses.courseWorkMaterials.create({
        courseId: args.courseId,
        requestBody: {
          title: args.title,
          description: args.description,
          materials: materials(args.driveFileIds, args.links),
          topicId: args.topicId,
          state: args.state,
          scheduledTime: scheduledTime(args.scheduleFor),
        },
      });
      return postResult(data);
    }),
  );

  return server;
}
