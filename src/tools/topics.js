import * as z from 'zod';
import { courseId, destructive, listAll, readOnly, tool, writes } from './shared.js';

const topicResult = (topic) => ({ topicId: topic.topicId, name: topic.name });

export function registerTopicTools(server) {
  server.registerTool(
    'list_topics',
    {
      title: 'List topics in a class',
      description: 'Lists the Classwork topic headings in a class.',
      inputSchema: { courseId },
      annotations: readOnly,
    },
    tool(async ({ courseId }, { classroom }) =>
      (await listAll((page) => classroom.courses.topics.list({ courseId, ...page }), 'topic')).map(topicResult),
    ),
  );

  server.registerTool(
    'create_topic',
    {
      title: 'Create a topic',
      description:
        'Adds a topic heading to Classwork. New topics appear at the top; Classroom does not let apps reorder them.',
      inputSchema: { courseId, name: z.string() },
      annotations: writes,
    },
    tool(async ({ courseId, name }, { classroom }) => {
      const { data } = await classroom.courses.topics.create({ courseId, requestBody: { name } });
      return topicResult(data);
    }),
  );

  server.registerTool(
    'rename_topic',
    {
      title: 'Rename a topic',
      description: 'Renames a Classwork topic heading.',
      inputSchema: { courseId, topicId: z.string(), name: z.string() },
      annotations: writes,
    },
    tool(async ({ courseId, topicId, name }, { classroom }) => {
      const { data } = await classroom.courses.topics.patch({
        courseId,
        id: topicId,
        updateMask: 'name',
        requestBody: { name },
      });
      return topicResult(data);
    }),
  );

  server.registerTool(
    'delete_topic',
    {
      title: 'Delete a topic',
      description:
        'Deletes a topic heading. The posts under it are kept and move to the no-topic area. Confirm with the teacher first.',
      inputSchema: { courseId, topicId: z.string() },
      annotations: destructive,
    },
    tool(async ({ courseId, topicId }, { classroom }) => {
      await classroom.courses.topics.delete({ courseId, id: topicId });
      return { deleted: topicId };
    }),
  );
}
