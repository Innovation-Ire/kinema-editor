export const photoTypes = ["image/jpeg", "image/png", "image/webp"] as const;
export function isPhoto(type: string | null | undefined): type is (typeof photoTypes)[number] {
	return photoTypes.some((value) => value === type);
}
export function photoType(file: { type: string; name: string }) {
	if (isPhoto(file.type)) return file.type;
	const extension = file.name.split(".").pop()?.toLowerCase();
	if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
	if (extension === "png" || extension === "webp") return `image/${extension}`;
	return null;
}
export const MEDIA_ACCEPT = "video/*,.mov,.mp4,.m4v,.mxf,.mkv,.mts,.m2ts,image/jpeg,image/png,image/webp";
