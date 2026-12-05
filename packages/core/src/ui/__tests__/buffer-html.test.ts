import { describe, expect, test } from "bun:test";
import { buffer_html } from "../buffer-html";

const chunk_stream = (chunks: string[]): ReadableStream<Uint8Array> => {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
};

const failing_stream = (first_chunk: string): ReadableStream<Uint8Array> =>
	new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(first_chunk));
			controller.error(new Error("render exploded"));
		},
	});

const html_source = (stream: ReadableStream<Uint8Array>): Response =>
	new Response(stream, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });

describe("buffer_html", () => {
	test("mid-stream render error becomes a 500 with the render-error marker", async () => {
		const source = html_source(failing_stream("<html><body>partial"));
		const result = await buffer_html(() => Promise.resolve(source), { route: "/project/x/runs/y" });

		expect(result.status).toBe(500);
		expect(result.headers.get("content-type")).toContain("text/html");
		expect(await result.text()).toContain('data-testid="render-error"');
	});

	test("clean html stream is fully buffered with the same status and body", async () => {
		const source = html_source(chunk_stream(["<html><body>", "hello", "</body></html>"]));
		const result = await buffer_html(() => Promise.resolve(source), { route: "/x" });

		expect(result.status).toBe(200);
		expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(await result.text()).toBe("<html><body>hello</body></html>");
	});

	test("json response passes through untouched (same object, body unconsumed)", async () => {
		const source = Response.json({ ok: true });
		const result = await buffer_html(() => Promise.resolve(source), { route: "/x" });

		expect(result).toBe(source);
		expect(result.headers.get("content-type")).toContain("application/json");
		expect(await result.json()).toEqual({ ok: true });
	});

	test("redirect response passes through untouched", async () => {
		const source = new Response(null, { status: 302, headers: { Location: "/elsewhere" } });
		const result = await buffer_html(() => Promise.resolve(source), { route: "/x" });

		expect(result).toBe(source);
		expect(result.status).toBe(302);
	});
});
