import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "sqlite",
	schema: ["./apps/worker/db/schema.ts", "./apps/worker/db/schema/*.ts"],
	out: "./migrations",
});
