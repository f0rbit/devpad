import IslandBoundary from "@/lib/island-boundary";
import { CodeBlock } from "@f0rbit/ui";

const INSTALL = "bun add @devpad/blog";

const FETCH = `const posts = await devpad
  .blog
  .getByProject("my-app")`;

export default function ApiSteps() {
	return (
		<IslandBoundary component="ApiSteps">
			<ApiStepsContent />
		</IslandBoundary>
	);
}

function ApiStepsContent() {
	return (
		<div class="grid grid-3 landing-grid">
			<div class="stack stack-sm">
				<span class="text-sm text-faint">install</span>
				<CodeBlock language="bash" code={INSTALL} />
			</div>
			<div class="stack stack-sm">
				<span class="text-sm text-faint">fetch</span>
				<CodeBlock language="typescript" code={FETCH} />
			</div>
			<div class="stack stack-sm">
				<span class="text-sm text-faint">render</span>
				<div class="render-preview" aria-hidden="true">
					<div class="render-line render-line--title" />
					<div class="render-line render-line--short" />
					<div class="render-line render-line--medium" />
					<div class="render-line render-line--long" />
				</div>
			</div>
		</div>
	);
}
