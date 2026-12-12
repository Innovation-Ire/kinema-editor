// Agent-guide recipe for comment attachments, appended to the guide in
// apps/worker/mcp/docs.ts (and docs/agents.md).
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_COMMENT } from "#shared/contract.ts";
import { ATTACHMENT_PART_SIZE_BYTES } from "#shared/operations/attachments.ts";

const MB = 1024 ** 2;

export const ATTACHMENT_RECIPES = `## Recipes: comment attachments

A comment can carry up to ${MAX_ATTACHMENTS_PER_COMMENT} files: images (PNG, JPEG, WebP, GIF, AVIF, HEIC; ${MAX_ATTACHMENT_BYTES.image / MB} MB), PDFs (${MAX_ATTACHMENT_BYTES.pdf / MB} MB) and short reference clips (MP4, MOV, WebM; ${MAX_ATTACHMENT_BYTES.video / MB} MB). Upload first, then post. Comments carry each file's metadata (\`attachments\`); signed URLs come from \`GET /api/videos/:id/attachments\` (all of a video's, one call) or \`GET /api/attachments/:attachmentId\`, valid for an hour.

### Post a note with a reference image

\`\`\`http
POST /api/videos/v_launch3/attachments
{ "filename": "logo-reference.png", "contentType": "image/png", "sizeBytes": 482113, "width": 1920, "height": 1080 }
→ 201 { "attachment": { "id": "att_ref1", "status": "uploading", … },
        "upload": { "method": "put", "url": "https://…/attachments/v_launch3/att_ref1/logo-reference.png?X-Amz-Signature=…", "parts": [], … } }

PUT <upload.url>            (the file's bytes: curl -T logo-reference.png "<upload.url>")

POST /api/attachments/att_ref1/complete
{}
→ 200 { "attachment": { "id": "att_ref1", "status": "ready", "url": "https://…", "downloadUrl": "https://…", … } }

POST /api/comments
{ "videoId": "v_launch3", "timecode": "00:00:12:12", "text": "Match this logo size.", "attachmentIds": ["att_ref1"] }
→ 201 { "comment": { …, "attachments": [ { "id": "att_ref1", "kind": "image", "filename": "logo-reference.png", … } ] } }
\`\`\`

Files over ${ATTACHMENT_PART_SIZE_BYTES / MB} MB come back as \`"method": "multipart"\`: PUT each \`upload.parts[].url\`, keep every response's \`ETag\`, and complete with \`{ "parts": [ { "partNumber": 1, "etag": "\\"…\\"" }, … ] }\`. To add a file to a comment you already posted, complete it with \`{ "commentId": "c_logo" }\` (your own comment; emits \`comment.attachment.added\`). \`DELETE /api/attachments/:attachmentId\` removes one (yours, or any as an admin). Uploads never put on a comment are deleted after a day.`;
