import * as z from 'zod';
import { courseId, destructive, listAll, patchOf, readOnly, tool, writes } from './shared.js';

const courseResult = (course) => ({
  id: course.id,
  name: course.name,
  section: course.section,
  room: course.room,
  subject: course.subject,
  state: course.courseState,
  classCode: course.enrollmentCode,
  link: course.alternateLink,
});

const person = (member) => ({
  userId: member.userId,
  name: member.profile?.name?.fullName,
  email: member.profile?.emailAddress,
});

export function registerClassTools(server) {
  server.registerTool(
    'list_classes',
    {
      title: 'List my classes',
      description: 'Lists the Google Classroom classes the signed-in teacher teaches, with their class codes.',
      inputSchema: { includeArchived: z.boolean().default(false) },
      annotations: readOnly,
    },
    tool(async ({ includeArchived }, { classroom }) => {
      const courses = await listAll(
        (page) =>
          classroom.courses.list({
            teacherId: 'me',
            courseStates: includeArchived ? ['ACTIVE', 'ARCHIVED', 'PROVISIONED'] : ['ACTIVE'],
            ...page,
          }),
        'courses',
      );
      return courses.map(courseResult);
    }),
  );

  server.registerTool(
    'create_class',
    {
      title: 'Create a class',
      description: 'Creates a new Google Classroom class taught by the signed-in teacher.',
      inputSchema: {
        name: z.string().describe('e.g. "10B Physics"'),
        section: z.string().optional(),
        room: z.string().optional(),
        subject: z.string().optional(),
        description: z.string().optional(),
      },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      const { data } = await classroom.courses.create({
        requestBody: { ...args, ownerId: 'me', courseState: 'ACTIVE' },
      });
      return courseResult(data);
    }),
  );

  server.registerTool(
    'update_class',
    {
      title: 'Change, archive or restore a class',
      description:
        'Changes a class name, section, room, subject or description, or archives (ARCHIVED) or restores (ACTIVE) it. Only the class owner can do this.',
      inputSchema: {
        courseId,
        name: z.string().optional(),
        section: z.string().optional(),
        room: z.string().optional(),
        subject: z.string().optional(),
        description: z.string().optional(),
        state: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
      },
      annotations: writes,
    },
    tool(async (args, { classroom }) => {
      const { data } = await classroom.courses.patch({
        id: args.courseId,
        ...patchOf({
          name: ['name', args.name],
          section: ['section', args.section],
          room: ['room', args.room],
          subject: ['subject', args.subject],
          description: ['description', args.description],
          courseState: ['courseState', args.state],
        }),
      });
      return courseResult(data);
    }),
  );

  server.registerTool(
    'list_people',
    {
      title: 'List students and teachers',
      description: 'Lists the students and teachers in a class, with their names, emails and userIds.',
      inputSchema: { courseId },
      annotations: readOnly,
    },
    tool(async ({ courseId }, { classroom }) => {
      const [students, teachers, invitations] = await Promise.all([
        listAll((page) => classroom.courses.students.list({ courseId, ...page }), 'students'),
        listAll((page) => classroom.courses.teachers.list({ courseId, ...page }), 'teachers'),
        listAll((page) => classroom.invitations.list({ courseId, ...page }), 'invitations'),
      ]);
      return {
        teachers: teachers.map(person),
        students: students.map(person),
        pendingInvitations: invitations.map((invite) => ({ id: invite.id, userId: invite.userId, role: invite.role })),
      };
    }),
  );

  server.registerTool(
    'invite_people',
    {
      title: 'Invite students or teachers',
      description: 'Invites people to a class by email. They join when they accept the invitation.',
      inputSchema: {
        courseId,
        emails: z.array(z.string().email()).min(1),
        role: z.enum(['STUDENT', 'TEACHER']).default('STUDENT'),
      },
      annotations: writes,
    },
    tool(async ({ courseId, emails, role }, { classroom }) =>
      Promise.all(
        emails.map(async (userId) => {
          try {
            await classroom.invitations.create({ requestBody: { courseId, userId, role } });
            return { email: userId, invited: true };
          } catch (error) {
            return { email: userId, invited: false, reason: error?.response?.data?.error?.message ?? error.message };
          }
        }),
      ),
    ),
  );

  server.registerTool(
    'remove_person',
    {
      title: 'Remove a student or teacher',
      description: 'Removes a student or co-teacher from a class. Confirm with the teacher first.',
      inputSchema: {
        courseId,
        userId: z.string().describe('userId or email from list_people.'),
        role: z.enum(['STUDENT', 'TEACHER']),
      },
      annotations: destructive,
    },
    tool(async ({ courseId, userId, role }, { classroom }) => {
      const members = role === 'STUDENT' ? classroom.courses.students : classroom.courses.teachers;
      await members.delete({ courseId, userId });
      return { removed: userId, role };
    }),
  );
}
