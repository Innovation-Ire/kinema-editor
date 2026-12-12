import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, D1Shim } from "../src/host/d1.ts";

const notes = sqliteTable("notes", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	slug: text("slug").notNull().unique(),
	done: integer("done", { mode: "boolean" }).notNull().default(false),
});

describe("D1 shim", () => {
	let sqlite: DatabaseSync;
	let d1: D1Shim;
	beforeEach(() => {
		sqlite = new DatabaseSync(":memory:");
		applyMigrations(sqlite, [
			[
				"0000_init",
				"CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, done INTEGER NOT NULL DEFAULT 0);\n--> statement-breakpoint\nCREATE INDEX notes_done ON notes (done);",
			],
		]);
		d1 = new D1Shim(sqlite);
	});

	it("applies migrations once and records them like wrangler", () => {
		expect(
			applyMigrations(sqlite, [
				["0000_init", "SELECT 1"],
				["0001_more", "ALTER TABLE notes ADD COLUMN body TEXT"],
			]),
		).toEqual(["0001_more"]);
		const names = sqlite
			.prepare("SELECT name FROM d1_migrations ORDER BY id")
			.all()
			.map((r) => r.name);
		expect(names).toEqual(["0000_init", "0001_more"]);
	});

	it("rolls back a failing migration and names it", () => {
		expect(() =>
			applyMigrations(sqlite, [["0002_bad", "CREATE TABLE x (a);\n--> statement-breakpoint\nNOT SQL"]]),
		).toThrow(/migration 0002_bad failed/);
		expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'x'").get()).toBeUndefined();
	});

	it("binds, runs, reads with all/first/raw and reports changes", async () => {
		const run = await d1.prepare("INSERT INTO notes (slug, done) VALUES (?, ?)").bind("a", true).run();
		expect(run.meta.changes).toBe(1);
		expect(run.meta.last_row_id).toBe(1);
		expect((await d1.prepare("SELECT * FROM notes").all()).results).toEqual([{ id: 1, slug: "a", done: 1 }]);
		expect(await d1.prepare("SELECT slug FROM notes WHERE id = ?").bind(1).first("slug")).toBe("a");
		expect(await d1.prepare("SELECT * FROM notes WHERE id = ?").bind(9).first()).toBeNull();
		expect(await d1.prepare("SELECT id, slug FROM notes").raw({ columnNames: true })).toEqual([
			["id", "slug"],
			[1, "a"],
		]);
		await expect(d1.prepare("SELECT slug FROM notes").first("nope")).rejects.toThrow(/D1_COLUMN_NOTFOUND/);
	});

	it("wraps errors as D1_ERROR with the SQLite error as cause (the Worker's unique check reads it)", async () => {
		await d1.prepare("INSERT INTO notes (slug) VALUES ('a')").run();
		const error = await d1
			.prepare("INSERT INTO notes (slug) VALUES ('a')")
			.run()
			.catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toMatch(/^D1_ERROR: .*UNIQUE constraint failed/);
		expect((error as Error).cause).toBeInstanceOf(Error);
	});

	it("runs a batch as one transaction", async () => {
		const ok = await d1.batch([
			d1.prepare("INSERT INTO notes (slug) VALUES (?)").bind("b"),
			d1.prepare("INSERT INTO notes (slug) VALUES (?)").bind("c"),
		]);
		expect(ok.map((r) => r.meta.changes)).toEqual([1, 1]);
		await expect(
			d1.batch([
				d1.prepare("INSERT INTO notes (slug) VALUES (?)").bind("d"),
				d1.prepare("INSERT INTO notes (slug) VALUES (?)").bind("b"),
			]),
		).rejects.toThrow(/UNIQUE/);
		expect(
			(await d1.prepare("SELECT slug FROM notes ORDER BY slug").all()).results.map((r) => r.slug),
		).toEqual(["b", "c"]);
	});

	it("serves drizzle-orm/d1 unchanged, including RETURNING and sessions", async () => {
		const db = drizzle(d1 as never);
		const [row] = await db.insert(notes).values({ slug: "x", done: true }).returning();
		expect(row).toEqual({ id: 1, slug: "x", done: true });
		await db.update(notes).set({ done: false }).where(eq(notes.slug, "x"));
		expect(await db.select().from(notes)).toEqual([{ id: 1, slug: "x", done: false }]);
		const batch = await db.batch([db.insert(notes).values({ slug: "y" }), db.select().from(notes)]);
		expect(batch[1]).toHaveLength(2);
		expect(d1.withSession().getBookmark()).toBeNull();
	});

	it("refuses values D1 can't bind", () => {
		expect(() => d1.prepare("SELECT ?").bind({ a: 1 })).toThrow(/D1_TYPE_ERROR/);
	});
});
