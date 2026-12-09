import { Status } from "@f0rbit/ui";
import type { Component } from "solid-js";

const DevpadConnection: Component = () => {
	return (
		<div class="stack stack-sm">
			<div class="row">
				<Status state="active" label="connected through your devpad login" />
			</div>
			<p class="text-sm text-muted">Your devpad projects are available in the post editor.</p>
		</div>
	);
};

export default DevpadConnection;
