// Vite's `?raw` imports (the QC tests load captured ffmpeg output this way).
declare module "*?raw" {
	const content: string;
	export default content;
}
