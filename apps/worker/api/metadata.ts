import { Hono } from "hono";
import { fieldBody, type MetadataField } from "#shared/operations/library.ts";
import { currentTeam } from "../bootstrap.ts";
import { type AppEnv, apiError, newId } from "../http.ts";
import { parseBody, requireWrite } from "./access.ts";
import { isUniqueViolation } from "./video-store.ts";

export const metadataRoutes = new Hono<AppEnv>();
async function fields(env: Env, teamId: string): Promise<MetadataField[]> {
	const { results } = await env.DB.prepare(
		"select id,name,type,options from metadata_fields where team_id=? order by name",
	)
		.bind(teamId)
		.all<Omit<MetadataField, "options"> & { options: string }>();
	return results.map((row) => ({ ...row, options: JSON.parse(row.options) }));
}
metadataRoutes.get("/metadata-fields", async (c) => {
	const team = await currentTeam(c.var.db);
	return c.json({ data: await fields(c.env, team.id) });
});
metadataRoutes.post("/metadata-fields", async (c) => {
	requireWrite(c.var.user);
	const team = await currentTeam(c.var.db);
	const field = await parseBody(c, fieldBody);
	if (
		field.type === "choice"
			? !field.options.length || new Set(field.options).size !== field.options.length
			: field.options.length > 0
	)
		apiError(400, "invalid_body", "Only choice fields take options. Give each option a unique name.");
	const id = newId();
	try {
		await c.env.DB.prepare("insert into metadata_fields (id,team_id,name,type,options) values (?,?,?,?,?)")
			.bind(id, team.id, field.name, field.type, JSON.stringify(field.options))
			.run();
	} catch (error) {
		if (isUniqueViolation(error)) apiError(409, "conflict", "This field already exists.");
		throw error;
	}
	return c.json({ field: { id, ...field } }, 201);
});
export async function validateMetadata(env: Env, teamId: string, values: Record<string, string>) {
	const definitions = new Map((await fields(env, teamId)).map((field) => [field.id, field]));
	const entries = Object.entries(values);
	if (entries.length > 100) apiError(400, "invalid_body", "Use at most 100 fields per item.");
	const people = entries.filter(([id]) => definitions.get(id)?.type === "person").map(([, value]) => value);
	const members = people.length
		? await env.DB.prepare(
				"select id from users where removed_at is null and id in (select value from json_each(?))",
			)
				.bind(JSON.stringify(people))
				.all<{ id: string }>()
		: null;
	for (const [id, value] of entries) {
		const field = definitions.get(id);
		if (!field) apiError(400, "invalid_body", "Unknown metadata field.");
		const bad = () => apiError(400, "invalid_body", `Invalid value for ${field.name}.`);
		switch (field.type) {
			case "date":
				if (
					!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
					!Number.isFinite(Date.parse(value)) ||
					new Date(value).toISOString().slice(0, 10) !== value
				)
					bad();
				break;
			case "number":
				if (!Number.isFinite(Number(value))) bad();
				break;
			case "rating":
				if (!/^[1-5]$/.test(value)) bad();
				break;
			case "person":
				if (!members?.results.some((person) => person.id === value)) bad();
				break;
			case "choice":
				if (!field.options.includes(value)) bad();
				break;
		}
	}
}
