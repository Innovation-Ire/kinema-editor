import { EVENT_TYPES, type EventType } from "#shared/api.ts";

/* What each event means, from the comments on EVENT_TYPES in
   shared/api.ts, grouped by what it's about. */

const NAMED_GROUPS: { group: string; label: string }[] = [
	{ group: "team", label: "Team" },
	{ group: "folder", label: "Folders" },
	{ group: "video", label: "Videos" },
	{ group: "comment", label: "Comments" },
	{ group: "member", label: "Members" },
	{ group: "key", label: "API keys" },
	{ group: "select", label: "Selects" },
	{ group: "stringout", label: "Stringouts" },
	{ group: "collection", label: "Collections" },
	{ group: "notification", label: "Notifications" },
	{ group: "file", label: "Storage" },
	{ group: "clip", label: "Clip exports" },
];
const OTHER_GROUP = "other";

/* Partial: event types are added to shared/api.ts as features land; one
   without words here shows its name (eventDescription). */
const EVENT_DESCRIPTION: Partial<Record<EventType, string>> = {
	"team.updated": "The team was renamed",
	"folder.created": "A folder was created",
	"folder.updated": "A folder was renamed or moved",
	"folder.deleted": "A folder was deleted",
	"video.created": "A video or a new version was added",
	"video.updated": "Title, description, review status, place, links or a variant name changed",
	"video.deleted": "A video was deleted",
	"video.variant.created": "A variant (an alternative look) was added to a version",
	"video.variant.picked": "A variant was picked for its version",
	"video.upload.completed": "An original or review copy finished uploading",
	"video.processing": "Encoding started",
	"video.ready": "A video became playable",
	"video.failed": "Processing failed",
	"video.reprocess.completed": "A 4K re-encode replaced the review copy",
	"video.indexed": "A video became searchable by picture and speech",
	"video.qc.completed": "A quality-check run finished",
	"video.shot.updated": "A shot’s tags or people changed",
	"select.created": "A select (a named range) was marked",
	"select.updated": "A select’s range, name, note, tags or colour changed",
	"select.deleted": "A select was deleted",
	"stringout.created": "A stringout was created",
	"stringout.updated": "A stringout’s name, description, folder or items changed",
	"stringout.deleted": "A stringout was deleted",
	"collection.created": "A collection was created",
	"collection.updated": "A collection’s name, description, folder, filter or members changed",
	"collection.deleted": "A collection was deleted",
	"file.checksum.mismatch": "A stored file failed its checksum",
	"file.storage_class.changed": "A file moved to another storage class",
	"clip.ready": "An exported clip finished",
	"clip.deleted": "An exported clip was deleted",
	"comment.created": "A comment or reply was posted",
	"comment.updated": "A comment was edited",
	"comment.resolved": "A comment was resolved",
	"comment.reopened": "A comment was reopened",
	"comment.deleted": "A comment was deleted",
	"comment.reaction.added": "Someone reacted to a comment",
	"comment.reaction.removed": "Someone took a reaction back",
	"notification.created": "A notification was sent to one person",
	"member.updated": "A member’s role changed",
	"member.removed": "A member was removed from the team",
	"member.joined": "Someone joined through an invite link or setup",
	"member.invite.created": "An invite link was created",
	"member.invite.revoked": "An invite link was revoked",
	"key.created": "An API key was created",
	"key.updated": "An API key was renamed or narrowed",
	"key.rotated": "An API key’s secret was rotated",
	"key.revoked": "An API key was revoked",
};

export function eventDescription(type: EventType) {
	return EVENT_DESCRIPTION[type] ?? type;
}

export function eventGroupOf(type: EventType) {
	return type.split(".")[0] ?? type;
}

/* Event types from areas with no group of their own (notifications, …). */
function isNamedGroup(group: string) {
	return NAMED_GROUPS.some((entry) => entry.group === group);
}

export function eventsInGroup(group: string) {
	if (group === OTHER_GROUP) return EVENT_TYPES.filter((type) => !isNamedGroup(eventGroupOf(type)));
	return EVENT_TYPES.filter((type) => eventGroupOf(type) === group);
}

export const EVENT_GROUPS = [...NAMED_GROUPS, { group: OTHER_GROUP, label: "Other" }].filter(
	({ group }) => eventsInGroup(group).length > 0,
);

export function eventsSummary(types: readonly EventType[] | null) {
	if (types === null) return "All events";
	return types.length === 1 ? (types[0] ?? "1 event") : `${types.length} event types`;
}

export function foldersSummary(folderIds: readonly string[] | null) {
	if (folderIds === null) return "All folders";
	return folderIds.length === 1 ? "1 folder" : `${folderIds.length} folders`;
}
