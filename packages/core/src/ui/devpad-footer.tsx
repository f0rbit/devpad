/** Site footer. No year: a hardcoded one goes stale, and the brand is the point. */
export function DevpadFooter(props: { text?: string }) {
	return (
		<footer>
			<p>{props.text ?? "devpad"}</p>
		</footer>
	);
}
