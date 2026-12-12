import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("serves /api/health without auth", async () => {
	const res = await SELF.fetch("https://kinema.test/api/health");
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ ok: true });
});
