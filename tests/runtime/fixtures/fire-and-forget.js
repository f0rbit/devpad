// Fire-and-forget probe for the workerd runtime harness (#155 incident class).
//
// Each route schedules the same piece of work — a short timer, then an
// outbound fetch to the harness's recorder — and differs only in how the
// handler relates to it:
//   /void       `void work()` then respond: the work is NOT owned by the
//               request; workerd tears the IoContext down once the response
//               is done and the work never reaches the recorder.
//   /await      `await work()` before responding: always recorded.
//   /wait-until `ctx.waitUntil(work())`: the sanctioned way to outlive the
//               response — recorded.
// The 25ms timer makes the void case deterministic (the fetch is never even
// issued before the context ends) rather than a race against a fast fetch.
const work = (mode) =>
	new Promise((resolve) => setTimeout(resolve, 25)).then(() =>
		fetch(`http://recorder.invalid/record?mode=${mode}`, { method: "POST" }),
	);

export default {
	async fetch(request, _env, ctx) {
		const { pathname } = new URL(request.url);
		if (pathname === "/void") {
			void work("void");
			return new Response("void");
		}
		if (pathname === "/await") {
			await work("await");
			return new Response("await");
		}
		if (pathname === "/wait-until") {
			ctx.waitUntil(work("wait-until"));
			return new Response("wait-until");
		}
		return new Response("not found", { status: 404 });
	},
};
