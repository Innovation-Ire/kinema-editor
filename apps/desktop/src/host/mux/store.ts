// The emulator's assets in mux.sqlite (node:sqlite), so they survive restarts.
// One JSON record per asset; a write-through in-memory map serves reads.
import { DatabaseSync } from "node:sqlite";
import type { PlaybackPlan, ProbeInfo } from "./media.ts";

export type AssetStatus = "preparing" | "ready" | "errored";

export type TrackRecord = {
	id: string;
	type: "video" | "audio" | "text";
	/** Text tracks: preparing | ready | errored | skipped. Audio: ready. Video: none. */
	status: string | null;
	textSource: string | null;
	languageCode: string | null;
	name: string | null;
	primary: boolean;
	createdAt: number;
};

export type AssetRecord = {
	id: string;
	playbackId: string;
	status: AssetStatus;
	passthrough: string | null;
	createdAt: number;
	inputUrl: string;
	/** The bytes on disk, once `resolveInput` found them. */
	inputPath: string | null;
	sizeBytes: number | null;
	maxResolutionTier: string | null;
	videoQuality: string | null;
	/** `inputs[0].generated_subtitles` from the create request. */
	generatedSubtitles: { language_code: string; name: string }[];
	probe: ProbeInfo | null;
	playback: PlaybackPlan | null;
	tracks: TrackRecord[];
	error: { type: string; messages: string[] } | null;
	/** The ready/errored webhook was acknowledged with a 2xx. */
	webhookDelivered: boolean;
};

export class AssetStore {
	private readonly db: DatabaseSync;
	private readonly byId = new Map<string, AssetRecord>();
	private readonly byPlayback = new Map<string, string>();

	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec(
			"CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, playback_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL)",
		);
		for (const row of this.db.prepare("SELECT record FROM assets").all()) {
			const record = JSON.parse(String(row.record)) as AssetRecord;
			this.byId.set(record.id, record);
			this.byPlayback.set(record.playbackId, record.id);
		}
	}

	all(): AssetRecord[] {
		return [...this.byId.values()];
	}

	get(id: string): AssetRecord | undefined {
		return this.byId.get(id);
	}

	getByPlaybackId(playbackId: string): AssetRecord | undefined {
		const id = this.byPlayback.get(playbackId);
		return id ? this.byId.get(id) : undefined;
	}

	/** Inserts or replaces the record. */
	put(record: AssetRecord): void {
		if (!this.db.isOpen) return;
		this.db
			.prepare(
				"INSERT INTO assets (id, playback_id, record) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record",
			)
			.run(record.id, record.playbackId, JSON.stringify(record));
		this.byId.set(record.id, record);
		this.byPlayback.set(record.playbackId, record.id);
	}

	delete(id: string): boolean {
		const record = this.byId.get(id);
		if (!record) return false;
		if (this.db.isOpen) this.db.prepare("DELETE FROM assets WHERE id = ?").run(id);
		this.byId.delete(id);
		this.byPlayback.delete(record.playbackId);
		return true;
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
	}
}
