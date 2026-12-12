// Agent-guide recipes for seen-by, mentions and the notifications inbox,
// appended to the guide in apps/worker/mcp/docs.ts (and docs/agents.md).

export const SOCIAL_RECIPES = `## Recipes: seen-by, mentions and notifications

### 13. Check who hasn't watched v3

\`\`\`http
GET /api/videos/v_launch1?expand=versions
→ 200 { "video": { …, "versions": { "data": [ …, { "versionNumber": 3, "variants": [ { "id": "v_launch3", … } ] } ] } } }

GET /api/videos/v_launch3/views?members=unfinished
→ 200 { "data": [
          { "user": { "name": "Ada Lovelace", … }, "percentWatched": 0.42, "lastPositionSeconds": 38.5, "completed": false, "lastSeenAt": 1765000000000, … },
          { "user": { "name": "Grace Hopper", … }, "percentWatched": 0, "lastSeenAt": null, … } ],
        "nextCursor": null }
\`\`\`

\`members=\` is \`viewers\` (default: who watched any of it), \`all\`, \`unseen\` (never started) or \`unfinished\` (not completed, unseen included). Views are per video, so a version or variant has its own. Players send \`POST /api/videos/:id/views { "positionSeconds", "watchedRanges"? }\` every ~10 seconds; the server merges them. An agent that reviewed a video records it, which also counts as completed:

\`\`\`http
POST /api/videos/v_launch3/views
{ "positionSeconds": 92.4, "completed": true }
→ 200 { "view": { "completed": true, … }, "recorded": true }
\`\`\`

### 14. Read your inbox and answer mentions

\`\`\`http
GET /api/notifications?unread=true&type=mention,reply
→ 200 { "data": [ { "id": "n_1", "type": "mention", "title": "Grace Hopper mentioned you on Launch film v3",
                    "body": "0:12 · @Ada Lovelace can you check the logo?", "videoId": "v_launch3", "commentId": "c_logo_q",
                    "timestampSeconds": 12.5, "links": { "app": "kinema://video/v_launch3?t=12.5&comment=c_logo_q", "web": "…" }, … } ],
        "nextCursor": null, "unreadCount": 1 }

GET /api/comments/c_logo_q?expand=replies,video          (the thread, before you answer)

POST /api/comments
{ "videoId": "v_launch3", "parentId": "c_logo_q", "text": "@grace scaled it to 120% in v4." }
→ 201 { "comment": { …, "mentions": [ { "id": "u_grace", "name": "Grace Hopper", … } ] } }

POST /api/notifications/read
{ "ids": ["n_1"] }
→ 200 { "updated": 1, "unreadCount": 0 }
\`\`\`

Mention someone with "@" and their full name or the part of their email before the "@" (\`@Grace Hopper\`, \`@grace\`), ignoring case; \`GET /api/team/members?q=gra\` finds them. A handle two members share mentions neither: use the email part. The comment's \`mentions\` lists who it reached.

You are notified about mentions, replies to your comments, new top-level comments on videos you uploaded, new versions or variants of cuts you commented on (when they are ready), your comments being resolved, and QC failures on your uploads; never about your own actions, including those of your own API keys. To follow them live, stream \`GET /api/events/stream?types=notification.created\` (or long-poll \`GET /api/events?types=notification.created&wait=25\`): each event's \`data.notification\` has the title, body, actor and links ready for a system notification, and \`desktop\` says whether the recipient wants one. Only the recipient sees these events. Turn types on or off with \`PATCH /api/me/notification-settings { "types": { "new_version": { "desktop": false } } }\`.

React to a comment with \`POST /api/comments/c_logo_q/reactions/thumbsup\` (or any single emoji, URL-encoded); \`DELETE\` the same path to take it back.`;
