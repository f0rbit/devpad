import type { Component } from "solid-js";

const DevpadConnection: Component = () => {
	return (
		<div class="devpad-connection">
			<p class="text-sm">
				<span style={{ color: "var(--success-fg)" }}>●</span> Connected via DevPad login
			</p>
			<p class="text-sm text-muted" style={{ "margin-top": "8px" }}>
				Your DevPad projects are available in the post editor.
			</p>
		</div>
	);
};

export default DevpadConnection;
