import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerClassTools } from './classes.js';
import { registerDriveTools } from './drive.js';
import { registerMarkingTools } from './marking.js';
import { registerPostTools } from './posts.js';
import { registerTopicTools } from './topics.js';

const INSTRUCTIONS = `This connector is signed in to the teacher's school Google account.
- For any file to post to Google Classroom, use this connector's school Drive tools, not another Google Drive connector, which may be a personal account whose files Classroom can't attach.
- Save posts as drafts unless the teacher asks for them to go out now, and confirm before deleting or removing anything.
- Google only lets this connector change, delete or grade posts it created itself. Posts made by hand in Classroom can be read (including students' work) but not changed.
- Not possible through Google's API: comments, reordering topics or posts, rubrics, reusing a post, and changing attachments after posting.`;

export function createServer() {
  const server = new McpServer({ name: 'google-classroom', version: '1.1.0' }, { instructions: INSTRUCTIONS });
  registerClassTools(server);
  registerTopicTools(server);
  registerPostTools(server);
  registerMarkingTools(server);
  registerDriveTools(server);
  return server;
}
