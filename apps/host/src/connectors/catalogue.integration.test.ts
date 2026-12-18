import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { migrate } from "../db/migrate.ts";
import { createPool, type Pool } from "../db/pool.ts";
import { ConnectorRepository } from "./postgres.ts";

const connectionString = process.env.KINEMA_TEST_DATABASE_URL;
test("PostgreSQL catalogue query filters and paginates local and remote assets in their project", {
	skip: !connectionString,
}, async () => {
	assert.ok(connectionString);
	const admin = createPool(connectionString);
	const schema = `kinema_catalogue_${randomUUID().replaceAll("-", "")}`;
	let pool: Pool | undefined;
	try {
		await admin.query(`CREATE SCHEMA ${schema}`);
		const url = new URL(connectionString);
		url.searchParams.set("options", `-c search_path=${schema}`);
		pool = createPool(url.toString());
		await migrate(pool);
		await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
		await pool.query(
			"INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0),('other','team','Other',0,0)",
		);
		for (const project of ["project", "other"]) {
			await pool.query(
				`INSERT INTO host_media(id,project_id,kind,original_name,local_path,sha256,size_bytes,status,metadata)
 SELECT $1 || '-local-' || lpad(i::text,3,'0'),$1,'original',
 CASE WHEN i<=65 THEN 'Rare 100%_Camera ' || i ELSE 'Unrelated clip ' || i END,
 '/fixture/' || i,lpad(i::text,64,'0'),1,'ready','{}'::jsonb FROM generate_series(1,70) AS i`,
				[project],
			);
			await pool.query(
				`INSERT INTO host_drive_connections(id,project_id,credential_ref,root_folder_id,state,limits,autonomous_sourcing)
 VALUES($1,$2,'fixture-ref','root','active','{"liveGate":{"checkedAt":"2026-12-18"}}',true)`,
				[`${project}-connection`, project],
			);
			await pool.query(
				`INSERT INTO host_drive_catalog(connection_id,file_id,version,original_name,parent_id,size_bytes,can_download,discovery,seen_scan_id)
 SELECT $1,'file-' || i,'1',CASE WHEN i<=65 THEN 'Rare 100%_Camera ' || i ELSE 'Unrelated clip ' || i END,
 'root',1,true,jsonb_build_object('assetId',$2 || '-remote-' || lpad(i::text,3,'0')),'scan' FROM generate_series(1,70) AS i`,
				[`${project}-connection`, project],
			);
		}
		const repository = new ConnectorRepository(pool);
		async function pages(includeRemote: boolean, query: string) {
			const result: string[][] = [];
			let cursor: string | undefined;
			do {
				const page = await repository.candidates("project", includeRemote, query, cursor);
				assert.ok(page.items.length <= 50);
				result.push(page.items.map((item) => item.assetId));
				if (page.nextCursor) assert.notEqual(page.nextCursor, cursor);
				cursor = page.nextCursor;
				assert.ok(result.length < 10, "Pagination must terminate");
			} while (cursor);
			return result;
		}
		const local = await pages(false, "rare 100%_camera");
		assert.deepEqual(
			local.map((page) => page.length),
			[50, 15],
		);
		assert.ok(local[1]?.includes("project-local-065"));
		const combined = await pages(true, "RARE 100%_CAMERA");
		assert.deepEqual(
			combined.map((page) => page.length),
			[50, 50, 30],
		);
		const all = combined.flat();
		assert.equal(new Set(all).size, 130);
		assert.ok(combined[2]?.includes("project-remote-065"));
		assert.ok(all.every((id) => id.startsWith("project-") && !id.endsWith("070")));
		assert.equal((await pages(true, "*")).flat().length, 140);
		assert.deepEqual((await repository.candidates("project", true, "100X_camera")).items, []);
		assert.deepEqual((await repository.candidates("missing-project", true, "*")).items, []);
		await pool.query("UPDATE host_drive_connections SET state='paused' WHERE project_id='project'");
		assert.equal((await pages(true, "rare")).flat().length, 65);
	} finally {
		await pool?.end();
		try {
			await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await admin.end();
		}
	}
});
