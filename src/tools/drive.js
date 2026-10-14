import { Readable } from 'node:stream';
import * as z from 'zod';
import { readOnly, tool, writes } from './shared.js';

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
const ALL_DRIVES = { corpora: 'allDrives', includeItemsFromAllDrives: true, supportsAllDrives: true };

const escapeQuery = (text) => text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function uploadToDrive(drive, { name, mimeType, convertTo, body, folderId }) {
  const { data } = await drive.files.create({
    requestBody: { name, ...(convertTo && { mimeType: convertTo }), ...(folderId && { parents: [folderId] }) },
    media: { mimeType, body: Readable.from(body) },
    fields: DRIVE_FIELDS,
    supportsAllDrives: true,
  });
  return data;
}

export function registerDriveTools(server) {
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
        ...ALL_DRIVES,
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
      const { data } = await drive.files.list({
        q: `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains '${escapeQuery(folderName)}'`,
        orderBy: 'modifiedTime desc',
        pageSize: 5,
        fields: 'files(id, name, webViewLink)',
        ...ALL_DRIVES,
      });
      if (!data.files?.length) throw new Error(`No Drive folder called "${folderName}". Check the name in drive.google.com.`);
      return Promise.all(
        data.files.map(async (folder) => {
          const { data: contents } = await drive.files.list({
            q: `'${folder.id}' in parents and trashed = false`,
            orderBy: 'folder, name',
            pageSize: limit,
            fields: `files(${DRIVE_FIELDS})`,
            ...ALL_DRIVES,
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
        "Uploads a file (for example a .docx, .pptx or .pdf made in this chat) to the teacher's school (work) Google Drive, ready to attach. Pass the file as base64. Up to about 3 MB.",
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
        "Creates a Google Doc in the teacher's school (work) Drive from HTML (headings, paragraphs, lists, tables, bold). Good for worksheets and instructions written in this chat.",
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
}
