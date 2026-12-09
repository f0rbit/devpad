import {
	Banner,
	Button,
	CodeBlock,
	FormField,
	Input,
	Modal,
	ModalBody,
	ModalFooter,
	ModalHeader,
	ModalTitle,
	Textarea,
} from "@f0rbit/ui";
import { type Component, createSignal, Show } from "solid-js";
import { run_task } from "@/lib/run-task";
import { form } from "../../lib/form-utils";

type TokenFormProps = {
	isOpen: boolean;
	onSubmit: (data: { name: string; note?: string }) => Promise<{ key: string }>;
	onClose: () => void;
};

const TokenForm: Component<TokenFormProps> = (props) => {
	const [name, setName] = createSignal("");
	const [note, setNote] = createSignal("");
	const [generatedKey, setGeneratedKey] = createSignal<string | null>(null);
	const formState = form.create();

	const reset = () => {
		setName("");
		setNote("");
		setGeneratedKey(null);
		formState.setError(null);
	};

	const handleClose = () => {
		reset();
		props.onClose();
	};

	const handleSubmit = async (e: Event) => {
		e.preventDefault();
		const trimmedName = name().trim();
		if (!trimmedName) return;

		const result = await formState.handleSubmit(() =>
			props.onSubmit({
				name: trimmedName,
				note: note().trim() || undefined,
			}),
		);
		if (result) setGeneratedKey(result.key);
	};

	const submit = (e: Event) => {
		run_task(handleSubmit(e), { component: "token-form", action: "submit" });
	};

	return (
		<Modal open={props.isOpen} onClose={handleClose}>
			<ModalHeader>
				<ModalTitle>new api token</ModalTitle>
			</ModalHeader>
			<Show
				when={generatedKey()}
				keyed
				fallback={
					<>
						<ModalBody>
							<form id="token-form" class="stack" onSubmit={submit}>
								<Show when={formState.error()}>
									<Banner tone="error" title="couldn't create the token">
										{formState.error()}
									</Banner>
								</Show>
								<FormField label="name" id="token-name" required>
									<Input
										id="token-name"
										value={name()}
										onInput={(e) => setName(e.currentTarget.value)}
										placeholder="e.g. forbit.dev reader"
										disabled={formState.submitting()}
									/>
								</FormField>
								<FormField label="note" id="token-note" description="optional">
									<Textarea
										id="token-note"
										value={note()}
										onInput={(e) => setNote(e.currentTarget.value)}
										placeholder="what is this token for?"
										rows={3}
										disabled={formState.submitting()}
									/>
								</FormField>
							</form>
						</ModalBody>
						<ModalFooter>
							<Button variant="secondary" onClick={handleClose} disabled={formState.submitting()}>
								cancel
							</Button>
							<Button
								type="submit"
								form="token-form"
								variant="primary"
								loading={formState.submitting()}
								disabled={formState.submitting() || !name().trim()}
							>
								create token
							</Button>
						</ModalFooter>
					</>
				}
			>
				{(key) => (
					<>
						<ModalBody>
							<div class="stack">
								<Banner tone="success" title="token created">
									Copy it now: it won't be shown again.
								</Banner>
								<CodeBlock language="api key" code={key} />
							</div>
						</ModalBody>
						<ModalFooter>
							<Button variant="primary" onClick={handleClose}>
								done
							</Button>
						</ModalFooter>
					</>
				)}
			</Show>
		</Modal>
	);
};

export default TokenForm;
