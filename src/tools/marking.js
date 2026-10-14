import * as z from 'zod';
import { formatLocal } from '../time.js';
import { courseId, listAll, readOnly, timeZone, tool, writes } from './shared.js';

const courseWorkId = z.string().describe('The assignment or question id from list_classwork.');

function attachmentsOf(submission) {
  return (submission.assignmentSubmission?.attachments ?? []).map((attachment) => {
    if (attachment.driveFile) return { title: attachment.driveFile.title, link: attachment.driveFile.alternateLink };
    if (attachment.link) return { title: attachment.link.title, link: attachment.link.url };
    if (attachment.form) return { title: attachment.form.title, link: attachment.form.formUrl };
    return { title: attachment.youTubeVideo?.title, link: attachment.youTubeVideo?.alternateLink };
  });
}

export function registerMarkingTools(server) {
  server.registerTool(
    'list_submissions',
    {
      title: "See students' work",
      description:
        "Lists each student's work on an assignment or question: status, late or not, grades, attached files and answers. Works for any assignment, including ones made by hand.",
      inputSchema: {
        courseId,
        courseWorkId,
        status: z
          .enum(['ALL', 'TURNED_IN', 'RETURNED', 'NOT_TURNED_IN'])
          .default('ALL')
          .describe('NOT_TURNED_IN covers work not started and work reclaimed by the student.'),
      },
      annotations: readOnly,
    },
    tool(async ({ courseId, courseWorkId, status }, { classroom }) => {
      const states = {
        ALL: undefined,
        TURNED_IN: ['TURNED_IN'],
        RETURNED: ['RETURNED'],
        NOT_TURNED_IN: ['NEW', 'CREATED', 'RECLAIMED_BY_STUDENT'],
      }[status];
      const [submissions, students] = await Promise.all([
        listAll(
          (page) => classroom.courses.courseWork.studentSubmissions.list({ courseId, courseWorkId, states, ...page }),
          'studentSubmissions',
        ),
        listAll((page) => classroom.courses.students.list({ courseId, ...page }), 'students'),
      ]);
      const names = new Map(students.map((student) => [student.userId, student.profile?.name?.fullName]));
      return submissions.map((submission) => ({
        submissionId: submission.id,
        student: names.get(submission.userId) ?? submission.userId,
        status: submission.state,
        late: Boolean(submission.late),
        draftGrade: submission.draftGrade,
        assignedGrade: submission.assignedGrade,
        updated: submission.updateTime ? formatLocal(new Date(submission.updateTime), timeZone()) : undefined,
        answer: submission.shortAnswerSubmission?.answer ?? submission.multipleChoiceSubmission?.answer,
        attachments: attachmentsOf(submission),
        link: submission.alternateLink,
      }));
    }),
  );

  server.registerTool(
    'grade_submissions',
    {
      title: 'Give grades',
      description:
        'Sets grades on students\' work for an assignment made by this connector. "draft" grades only the teacher sees; "assigned" grades students see once the work is returned.',
      inputSchema: {
        courseId,
        courseWorkId,
        grades: z
          .array(z.object({ submissionId: z.string(), grade: z.number().min(0) }))
          .min(1),
        gradeType: z.enum(['draft', 'assigned']).default('draft'),
      },
      annotations: writes,
    },
    tool(async ({ courseId, courseWorkId, grades, gradeType }, { classroom }) => {
      const field = gradeType === 'draft' ? 'draftGrade' : 'assignedGrade';
      return Promise.all(
        grades.map(async ({ submissionId, grade }) => {
          try {
            await classroom.courses.courseWork.studentSubmissions.patch({
              courseId,
              courseWorkId,
              id: submissionId,
              updateMask: field,
              requestBody: { [field]: grade },
            });
            return { submissionId, [field]: grade };
          } catch (error) {
            return { submissionId, failed: error?.response?.data?.error?.message ?? error.message };
          }
        }),
      );
    }),
  );

  server.registerTool(
    'return_submissions',
    {
      title: 'Return work to students',
      description:
        'Returns students\' work on an assignment made by this connector, so they see their assigned grades. Only when the teacher has asked.',
      inputSchema: { courseId, courseWorkId, submissionIds: z.array(z.string()).min(1) },
      annotations: writes,
    },
    tool(async ({ courseId, courseWorkId, submissionIds }, { classroom }) =>
      Promise.all(
        submissionIds.map(async (id) => {
          try {
            await classroom.courses.courseWork.studentSubmissions.return({ courseId, courseWorkId, id, requestBody: {} });
            return { submissionId: id, returned: true };
          } catch (error) {
            return { submissionId: id, returned: false, reason: error?.response?.data?.error?.message ?? error.message };
          }
        }),
      ),
    ),
  );
}
