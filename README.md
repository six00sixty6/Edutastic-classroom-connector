# Google Classroom connector for Claude

Lets Claude, at claude.ai in any browser, post to your **work** Google Classroom
and attach files from your **work** Google Drive. Nothing is installed on the
work computer: the connector runs on Vercel and is added to your Claude account
once.

What Claude can do with it:

| Area | Tools |
| --- | --- |
| Classes | `list_classes`, `create_class`, `update_class` (rename, archive, restore) |
| People | `list_people`, `invite_people`, `remove_person` |
| Topics | `list_topics`, `create_topic`, `rename_topic`, `delete_topic` |
| Posts | `list_classwork`, `create_assignment`, `create_question`, `create_material`, `post_announcement`, `update_post`, `delete_post` |
| Marking | `list_submissions`, `grade_submissions`, `return_submissions` |
| School Drive | `find_school_drive_files`, `list_school_drive_folder`, `upload_to_school_drive`, `create_school_google_doc` |

Posts can go to the whole class or chosen students, and be scheduled.

Google's API does not allow comments, reordering topics or posts, rubrics,
reusing a post, or changing attachments after posting. It also only lets the
connector change, delete or grade posts the connector made; it can still read
everything, including students' work on posts you made by hand.

Posts are saved as **drafts** unless you tell Claude to publish now, so you can
check them in Classroom first. You can schedule them too.

## Getting files from the work computer

The connector can't see the work Mac's desktop, since nothing runs there.
Either:

- drag the files into **drive.google.com** (work account), then ask Claude to
  find them by name; or
- attach the file to your Claude chat and ask Claude to upload it (up to about
  3 MB).

## One-time setup

### 1. Google Cloud (with your personal Google account)

At <https://console.cloud.google.com>:

1. Create a project, e.g. **Classroom Connector**.
2. **APIs & Services → Library**: enable **Google Classroom API** and
   **Google Drive API**.
3. **Google Auth Platform → Branding**: app name, your email. **Audience**:
   *External*, then under **Test users** add your **work** email.
4. **Clients → Create client → Web application**. Under **Authorised redirect
   URIs** add `https://<your-vercel-domain>/oauth/google/callback` (you get the
   domain in step 2; come back and add it). Copy the **Client ID** and
   **Client secret**.

### 2. Vercel

Deploy this folder as a new Vercel project. In **Settings → Environment
Variables** set:

| Name | Value |
| --- | --- |
| `GOOGLE_CLIENT_ID` | from step 1 |
| `GOOGLE_CLIENT_SECRET` | from step 1 |
| `TOKEN_SECRET` | a long random string: `openssl rand -base64 48` |
| `ALLOWED_EMAILS` | your work email (only these accounts can use it) |
| `TIMEZONE` | your school's time zone, e.g. `Europe/London` |
| `BASE_URL` | optional; defaults to the production domain |
| `PLANS_ORIGINS` | optional; sites allowed to send homework (default `https://plan.edutastic.org`, comma-separate more, e.g. `http://localhost:5173` for Plans development) |

Redeploy after setting them.

### 3. Claude

claude.ai → **Settings → Connectors → Add custom connector**. Name it
*Google Classroom* and use the URL `https://<your-vercel-domain>/mcp`. Click
**Connect** and sign in with your **work** Google account, ticking every box.

## Sending homework from Edutastic Plans

Plans can send a lesson's homework here, and it is saved as a **draft
assignment** in the matching Classroom class, to check and post from Classroom.

1. In Plans → **Settings → Google Classroom**, enter
   `https://<your-vercel-domain>` and click **Link Google Classroom**. Sign in
   with your **work** Google account, ticking every box.
2. Match each teaching group to its Classroom class.
3. On a lesson with homework, click **Send homework to Classroom**.

Plans keeps the link key inside its encrypted workspace. Like the connector's
other tokens, it needs no database; changing `TOKEN_SECRET` unlinks Plans too.

The connector answers Plans at:

| Endpoint | Does |
| --- | --- |
| `GET /plans/link?return_to=…&state=…` | Google sign-in, then back to Plans with `#link_key=…&state=…&email=…` |
| `GET /plans/classes` | Your active classes, to match to teaching groups |
| `POST /plans/homework` | Saves a draft assignment: `courseId`, `title`, optional `instructions`, `dueDate`, `dueTime`, `links`, `topicName`, `requestId` |

The last two take `Authorization: Bearer <link key>`. Errors are
`{ "error", "message" }`, where `401 relink` means link again from Settings.

## Good to know

- While the Google app is in *Testing*, Google ends the sign-in after 7 days.
  Reconnect in Claude's Connectors settings when Claude says sign-in has
  expired.
- Google will warn that the app is unverified. That's expected for your own
  app: choose *Continue*.
- Classroom only lets an app change posts that the app created. Anything you
  make by hand stays yours, and you can still edit the connector's posts by
  hand in Classroom.
- Changing `TOKEN_SECRET` signs everyone out.

## Development

```bash
npm install
npm test
cp .env.example .env   # fill in, with BASE_URL=http://localhost:3000
npm run dev
```
