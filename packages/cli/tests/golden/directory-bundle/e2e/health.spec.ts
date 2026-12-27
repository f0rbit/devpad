import { expect, test } from "@playwright/test";
import { z } from "zod";

const health_schema = z.object({ status: z.string(), service: z.string() });
const version_schema = z.object({ name: z.string(), version: z.string() });

test("/health returns ok", async ({ request }) => {
	const response = await request.get("/health");
	expect(response.status()).toBe(200);
	const body = health_schema.parse(await response.json());
	expect(body.status).toBe("ok");
	expect(body.service).toBe("directory-bundle");
});

test("/version returns the package name", async ({ request }) => {
	const response = await request.get("/version");
	expect(response.status()).toBe(200);
	const body = version_schema.parse(await response.json());
	expect(body.name).toBe("directory-bundle");
});
