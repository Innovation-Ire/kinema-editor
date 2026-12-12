import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { PencilIcon, PlusIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { api } from "#/lib/api.ts";
import { useMembers } from "#/lib/queries/team.ts";
import { useUpdateVideo } from "#/lib/queries/video.ts";
import type { Video } from "#shared/contract.ts";
import type { MetadataField } from "#shared/operations/library.ts";
import { InfoSection } from "./info-panel.tsx";

const types = {
	text: "Text",
	number: "Number",
	date: "Date",
	person: "Team member",
	rating: "Rating",
	choice: "Choice",
} as const;
const key = ["metadata-fields"];
export function useMetadataFields(enabled = true) {
	return useQuery({
		queryKey: key,
		enabled,
		queryFn: ({ signal }) => api<{ data: MetadataField[] }>("/api/metadata-fields", { signal }),
	});
}

export function MetadataInput({
	field,
	value,
	onChange,
	empty = "Unassigned",
	autoFocus = false,
}: {
	field: MetadataField;
	value: string;
	onChange?: (value: string) => void;
	empty?: string;
	autoFocus?: boolean;
}) {
	const members = useMembers({ enabled: field.type === "person" });
	const options =
		field.type === "person"
			? (members.data?.data.map((member) => ({ label: member.name, value: member.id })) ?? [])
			: field.type === "rating"
				? [1, 2, 3, 4, 5].map((number) => ({ label: "★".repeat(number), value: String(number) }))
				: field.options.map((option) => ({ label: option, value: option }));
	if (!onChange)
		return (
			<span className="break-words text-small">
				{options.find((option) => option.value === value)?.label ?? (value || "—")}
			</span>
		);
	if (field.type === "person" || options.length)
		return (
			<Select value={value} onValueChange={(next) => onChange(next ?? "")}>
				<SelectTrigger autoFocus={autoFocus} aria-label={field.name} className="w-full max-md:h-11">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="">{empty}</SelectItem>
					{options.map((option) => (
						<SelectItem key={option.value} value={option.value}>
							{option.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		);
	return (
		<Input
			visualSize="sm"
			autoFocus={autoFocus}
			className="max-md:h-11"
			type={field.type}
			step="any"
			maxLength={500}
			value={value}
			aria-label={field.name}
			placeholder={empty}
			onChange={(event) => onChange(event.target.value)}
		/>
	);
}

function NewField({ close }: { close: () => void }) {
	const [name, setName] = useState("");
	const [type, setType] = useState<MetadataField["type"]>("text");
	const [options, setOptions] = useState("");
	const client = useQueryClient();
	const create = useMutation({
		mutationFn: () =>
			api("/api/metadata-fields", {
				body: {
					name,
					type,
					options:
						type === "choice"
							? options
									.split(",")
									.map((value) => value.trim())
									.filter(Boolean)
							: [],
				},
			}),
		onSuccess: async () => {
			await client.invalidateQueries({ queryKey: key });
			close();
		},
		onError: (error) => toast.error(error.message),
	});
	return (
		<form
			className="flex flex-col gap-2 rounded-lg bg-inset p-2"
			onSubmit={(event) => {
				event.preventDefault();
				create.mutate();
			}}
		>
			<Input
				visualSize="sm"
				placeholder="Field name"
				aria-label="Field name"
				maxLength={64}
				value={name}
				onChange={(event) => setName(event.target.value)}
			/>
			<Select<MetadataField["type"]> value={type} onValueChange={(next) => next && setType(next)}>
				<SelectTrigger aria-label="Field type" className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{Object.entries(types).map(([id, label]) => (
						<SelectItem key={id} value={id}>
							{label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{type === "choice" ? (
				<Input
					visualSize="sm"
					aria-label="Choices"
					placeholder="Choices, separated by commas"
					value={options}
					onChange={(event) => setOptions(event.target.value)}
				/>
			) : null}
			<div className="flex justify-end gap-1">
				<Button variant="ghost" type="button" size="xs" onClick={close}>
					Cancel
				</Button>
				<Button type="submit" size="xs" disabled={!name.trim() || create.isPending}>
					Create field
				</Button>
			</div>
		</form>
	);
}

export function MetadataSection({ video, canEdit }: { video: Video; canEdit: boolean }) {
	const query = useMetadataFields();
	const [editing, setEditing] = useState<string | null>(null);
	const [adding, setAdding] = useState(false);
	const [draft, setDraft] = useState<{ video: Video; values: Record<string, string> } | null>(null);
	const update = useUpdateVideo();
	const fields = query.data?.data ?? [];
	const values = draft?.values ?? video.metadata ?? {};
	if (!canEdit && !fields.length) return null;
	return (
		<InfoSection
			title="Custom metadata"
			accessory={
				canEdit && !adding ? (
					<Button size="xs" className="max-md:h-11" variant="ghost" onClick={() => setAdding(true)}>
						<PlusIcon />
						New field
					</Button>
				) : null
			}
		>
			{adding ? <NewField close={() => setAdding(false)} /> : null}
			{query.isError ? (
				<Button size="xs" variant="ghost" onClick={() => void query.refetch()}>
					Retry fields
				</Button>
			) : null}
			{fields.map((field) => {
				const value = values[field.id] ?? "";
				const display = <MetadataInput field={field} value={value} />;
				return (
					<div key={field.id} className="flex min-h-8 items-center gap-3 text-small">
						<span className="w-30 shrink-0 break-words text-muted-foreground">{field.name}</span>
						<div className="min-w-0 flex-1 text-right">
							{!canEdit ? (
								display
							) : editing !== field.id ? (
								<Button
									variant="ghost"
									size={null}
									disabled={update.isPending}
									aria-label={`Edit ${field.name}`}
									className="group/property -mx-2 flex min-h-8 w-[calc(100%+1rem)] justify-between rounded-md px-2 text-right text-small font-normal whitespace-normal max-md:min-h-11"
									onClick={() => setEditing(field.id)}
								>
									<PencilIcon className="size-3 text-muted-foreground transition-opacity duration-(--duration-fast) group-hover/property:opacity-100 group-focus-visible/property:opacity-100 pointer-fine:opacity-0" />
									<span className="min-w-0">
										{value ? display : <span className="text-muted-foreground">Set value</span>}
									</span>
								</Button>
							) : (
								<MetadataInput
									autoFocus
									field={field}
									value={value}
									onChange={
										!update.isPending
											? (value) => {
													const next = { ...values };
													if (value) next[field.id] = value;
													else delete next[field.id];
													setDraft({ video: draft?.video ?? video, values: next });
												}
											: undefined
									}
								/>
							)}
						</div>
					</div>
				);
			})}
			{editing ? (
				<div className="flex justify-end gap-1 pt-1">
					<Button
						size="xs"
						className="max-md:h-11"
						variant="ghost"
						disabled={update.isPending}
						onClick={() => {
							setDraft(null);
							setEditing(null);
						}}
					>
						Cancel
					</Button>
					<Button
						size="xs"
						className="max-md:h-11"
						variant="primary"
						disabled={!draft || update.isPending}
						onClick={() =>
							draft &&
							update.mutate(
								{ video: draft.video, patch: { metadata: draft.values } },
								{
									onSuccess: () => {
										setDraft(null);
										setEditing(null);
										toast.success("Metadata saved");
									},
									onError: (error) => toast.error(error.message),
								},
							)
						}
					>
						Save metadata
					</Button>
				</div>
			) : null}
		</InfoSection>
	);
}
