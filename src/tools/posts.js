import * as z from 'zod';
import { classroomDue, formatClassroomDue } from '../time.js';
import {
  assignees,
  courseId,
  destructive,
  driveFileIds,
  dueDate,
  dueTime,
  links,
  listAll,
  materials,
  patchOf,
  postResult,
  readOnly,
  scheduleFor,
  scheduledTime,
  state,
  studentIds,
  timeZone,
  tool,
  topicId,
  writes,
} from './shared.js';

const kind = z
  .enum(['assignment', 'material', 'announcement'])
  .describe('assignment covers questions too; material is a resource with nothing to hand in; announcement is a Stream post.');

const resources = (classroom) => ({
  assignment: classroom.courses.courseWork,
  material: classroom.courses.courseWorkMaterials,
  announcement: classroom.courses.announcements,
});

const dueFields = (args) => (args.dueDate ? classroomDue(args.dueDate, args.dueTime, timeZone()) : {});

const workResult = (work) => ({
  ...postResult(work),
  due: formatClassroomDue(work.dueDate, work.dueTime, timeZone()),
});

const editableNote =
  'editableByConnector is false for posts made by hand in Classroom: this connector can read those but not change, delete or mark them.';

export function registerPostTools(server) {
  server.registerTool(
    'list_classwork',
    {
      title: 'List assignments, materials or announcements',
      description: `Lists recent posts of one kind in a class, drafts and scheduled posts included. ${editableNote}`,
      inputSchema: {
        courseId,
        kind: kind.default('assignment'),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: readOnly,
    },
    tool(async ({ courseId, kind, limit }, { classroom }) => {
      const states = ['PUBLISHED', 'DRAFT'];
      const query = { courseId, orderBy: 'updateTime desc' };
      if (kind === 'assignment') {
        const work = await listAll((page) => classroom.courses.courseWork.list({ ...query, courseWorkStates: states, ...page }), 'courseWork', limit);
        return work.map((item) => ({
          ...workResult(item),
          title: item.title,
          type: item.workType,
          maxPoints: item.maxPoints,
          topicId: item.topicId,
          editableByConnector: Boolean(item.associatedWithDeveloper),
        }));
      }
      if (kind === 'material') {
        const items = await listAll(
          (page) => classroom.courses.courseWorkMaterials.list({ ...query, courseWorkMaterialStates: states, ...page }),
          'courseWorkMaterial',
          limit,
        );
        return items.map((item) => ({
          ...postResult(item),
          title: item.title,
          topicId: item.topicId,
          editableByConnector: Boolean(item.associatedWithDeveloper),
        }));
      }
      const items = await listAll(
        (page) => classroom.courses.announcements.list({ ...query, announcementStates: states, ...page }),
        'announcements',
        limit,
      );
      return items.map((item) => ({
        ...postResult(item),
        text: item.text,
        editableByConnector: Boolean(item.associatedWithDeveloper),
      }));
    }),
  );

  server.registerTool(
    'post_announcement',
    {
      title: 'Post an announcement',
      description: "Posts to a class's Stream, optionally with Drive files or links attached.",
      inputSchema: { courseId, text: z.string(), driveFileIds, links, studentIds, state, scheduleFor },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      const { data } = await classroom.courses.announcements.create({
        courseId: args.courseId,
        requestBody: {
          text: args.text,
          materials: materials(args.driveFileIds, args.links),
          ...assignees(args.studentIds),
          state: args.state,
          scheduledTime: scheduledTime(args.scheduleFor),
        },
      });
      return postResult(data);
    }),
  );

  server.registerTool(
    'create_assignment',
    {
      title: 'Create an assignment',
      description: `Creates an assignment in a class's Classwork. Due dates and times are in ${timeZone()}.`,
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
        dueDate: dueDate.optional(),
        dueTime: dueTime.default('23:59'),
        maxPoints: z.number().min(0).optional().describe('Leave out for an ungraded assignment.'),
        topicId,
        studentIds,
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
          ...dueFields(args),
          maxPoints: args.maxPoints,
          topicId: args.topicId,
          ...assignees(args.studentIds),
          state: args.state,
          scheduledTime: scheduledTime(args.scheduleFor),
        },
      });
      return workResult(data);
    }),
  );

  server.registerTool(
    'create_question',
    {
      title: 'Ask a question',
      description: `Creates a short-answer or multiple-choice question in Classwork. Due dates and times are in ${timeZone()}.`,
      inputSchema: {
        courseId,
        question: z.string(),
        type: z.enum(['SHORT_ANSWER', 'MULTIPLE_CHOICE']),
        choices: z.array(z.string()).default([]).describe('The options, for MULTIPLE_CHOICE.'),
        instructions: z.string().optional(),
        driveFileIds,
        links,
        dueDate: dueDate.optional(),
        dueTime: dueTime.default('23:59'),
        maxPoints: z.number().min(0).optional().describe('Leave out for an ungraded question.'),
        topicId,
        studentIds,
        state,
        scheduleFor,
      },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      if (args.type === 'MULTIPLE_CHOICE' && args.choices.length < 2) {
        throw new Error('A multiple-choice question needs at least two choices.');
      }
      const { data } = await classroom.courses.courseWork.create({
        courseId: args.courseId,
        requestBody: {
          title: args.question,
          description: args.instructions,
          workType: `${args.type}_QUESTION`,
          ...(args.type === 'MULTIPLE_CHOICE' && { multipleChoiceQuestion: { choices: args.choices } }),
          materials: materials(args.driveFileIds, args.links),
          ...dueFields(args),
          maxPoints: args.maxPoints,
          topicId: args.topicId,
          ...assignees(args.studentIds),
          state: args.state,
          scheduledTime: scheduledTime(args.scheduleFor),
        },
      });
      return workResult(data);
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
        studentIds,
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
          ...assignees(args.studentIds),
          state: args.state,
          scheduledTime: scheduledTime(args.scheduleFor),
        },
      });
      return postResult(data);
    }),
  );

  server.registerTool(
    'update_post',
    {
      title: 'Change, move or publish a post',
      description: `Changes an assignment, question, material or announcement made by this connector: wording, due date, points, topic, schedule, or publishes a draft. Attachments cannot be changed after posting. ${editableNote}`,
      inputSchema: {
        courseId,
        kind,
        id: z.string().describe('The post id from list_classwork.'),
        title: z.string().optional().describe('Assignments, questions and materials.'),
        text: z.string().optional().describe('Instructions, material description, or announcement text.'),
        dueDate: dueDate.optional().describe('Assignments only. YYYY-MM-DD'),
        dueTime: dueTime.default('23:59'),
        removeDueDate: z.boolean().default(false),
        maxPoints: z.number().min(0).optional().describe('Assignments only.'),
        topicId: z.string().optional().describe('Move under this topic; "" takes it out of any topic.'),
        publish: z.boolean().default(false).describe('Publish a draft now. Only when the teacher has asked.'),
        scheduleFor,
      },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      const isWork = args.kind === 'assignment';
      const isAnnouncement = args.kind === 'announcement';
      if (!isWork && (args.dueDate || args.removeDueDate || args.maxPoints !== undefined)) {
        throw new Error('Only assignments and questions have due dates and points.');
      }
      if (isAnnouncement && (args.title || args.topicId !== undefined)) {
        throw new Error('Announcements have no title or topic; change their text instead.');
      }
      const due = args.dueDate ? classroomDue(args.dueDate, args.dueTime, timeZone()) : {};
      const clearDue = args.removeDueDate ? null : undefined;
      const patch = patchOf({
        title: ['title', args.title],
        [isAnnouncement ? 'text' : 'description']: [isAnnouncement ? 'text' : 'description', args.text],
        due_date: ['dueDate', due.dueDate ?? clearDue],
        due_time: ['dueTime', due.dueTime ?? clearDue],
        max_points: ['maxPoints', args.maxPoints],
        topic_id: ['topicId', args.topicId === '' ? null : args.topicId],
        state: ['state', args.publish ? 'PUBLISHED' : undefined],
        scheduled_time: ['scheduledTime', scheduledTime(args.scheduleFor)],
      });
      const { data } = await resources(classroom)[args.kind].patch({ courseId: args.courseId, id: args.id, ...patch });
      return isWork ? workResult(data) : postResult(data);
    }),
  );

  server.registerTool(
    'delete_post',
    {
      title: 'Delete a post',
      description: `Deletes an assignment, question, material or announcement made by this connector, with any student work on it. Confirm with the teacher first. ${editableNote}`,
      inputSchema: { courseId, kind, id: z.string() },
      annotations: destructive,
    },
    tool(async ({ courseId, kind, id }, { classroom }) => {
      await resources(classroom)[kind].delete({ courseId, id });
      return { deleted: id, kind };
    }),
  );
}
