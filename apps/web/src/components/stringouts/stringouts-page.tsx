// Every stringout the team can see, most recently changed first: one 52px
// row each (name over its length and who made it), opening the stringout.
// New stringout is the page's one primary; selects are one key away.
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { formatShortDate } from "#/components/folders/format.ts";
import { ListBulletsIcon, PlusIcon, ScissorsIcon } from "#/components/icons/icons.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { useMediaKeys } from "#/components/molecules/media/media-keys.ts";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { selectsPath, stringoutsPath } from "#/components/shell/paths.ts";
import { PageError } from "#/components/shell/route-states.tsx";
import { stringoutSummary } from "#/components/stringouts/stringout-page.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useRegisterCommands } from "#/lib/commands.ts";
import { useCreateStringout, useStringouts } from "#/lib/queries/stringouts.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";

const ROW =
	"group/row relative grid h-13 grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-3 transition-colors duration-(--duration-fast) ease-out hover:bg-state-hover has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-2 has-[a:focus-visible]:outline-focus-ring max-md:px-0";

export function StringoutsPage({ teamSlug }: { teamSlug: string }) {
	useDocumentTitle("Stringouts");
	const canEdit = useCanEdit();
	const isPhone = useMobileViewport();
	const navigate = useNavigate();
	const { data, error, isPending, isFetching, refetch } = useStringouts();
	const [creating, setCreating] = useState(false);
	const listRef = useRef<HTMLUListElement>(null);
	const keys = useMediaKeys(listRef, {});

	useShortcuts([
		{
			id: "stringouts.new",
			label: "New stringout",
			keys: "C",
			group: "Page",
			enabled: canEdit,
			run: () => setCreating(true),
		},
	]);
	useRegisterCommands("Stringouts", [
		{
			id: "stringouts.new",
			label: "New stringout",
			icon: <PlusIcon />,
			shortcut: "C",
			disabled: !canEdit,
			run: () => setCreating(true),
		},
		{
			id: "stringouts.selects",
			label: "Go to selects",
			icon: <ScissorsIcon />,
			run: () => void navigate({ to: selectsPath(teamSlug) }),
		},
	]);

	let content: ReactNode;
	if (isPending) {
		content = (
			<div aria-hidden className="flex flex-col">
				{[0, 1, 2, 3].map((row) => (
					<div key={row} className="grid h-13 grid-cols-[20px_minmax(0,1fr)] items-center gap-x-3">
						<Skeleton className="size-4 rounded-sm" />
						<span className="flex flex-col gap-1.5">
							<Skeleton className="h-3.5 w-48" />
							<Skeleton className="h-3 w-28" />
						</span>
					</div>
				))}
			</div>
		);
	} else if (error) {
		content = <PageError error={error} retrying={isFetching} onRetry={() => void refetch()} />;
	} else if (data.length === 0) {
		content = (
			<EmptyPanel
				icon={<ListBulletsIcon />}
				title="No stringouts yet"
				description="A stringout plays selects back to back and exports them to your editor."
				action={
					<Button variant="secondary" size="sm" render={<Link to={selectsPath(teamSlug)} />}>
						Browse selects
					</Button>
				}
			/>
		);
	} else {
		content = (
			<ul
				ref={listRef}
				data-media-list
				aria-label="Stringouts"
				onKeyDown={keys.onKeyDown}
				onFocus={keys.onFocus}
				className="-mx-3 flex flex-col max-md:mx-0"
			>
				{data.map((stringout) => (
					<li key={stringout.id} data-media-item data-media-id={stringout.id} className={ROW}>
						<ListBulletsIcon aria-hidden className="size-4 text-muted-foreground" />
						<span className="flex min-w-0 flex-col gap-0.5">
							<Link
								to={stringoutsPath(teamSlug, stringout.id)}
								data-media-focus
								className="truncate text-regular font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-md"
							>
								{stringout.name}
							</Link>
							<span className="truncate text-mini text-muted-foreground tabular-nums">
								{stringoutSummary(stringout)}
								{stringout.createdBy.name ? ` · ${stringout.createdBy.name}` : ""}
								{stringout.description ? ` · ${stringout.description}` : ""}
							</span>
						</span>
						<time
							dateTime={new Date(stringout.updatedAt).toISOString()}
							className="text-mini text-muted-foreground tabular-nums"
						>
							{formatShortDate(stringout.updatedAt)}
						</time>
					</li>
				))}
			</ul>
		);
	}

	return (
		<>
			<PageHeader
				title="Stringouts"
				phoneBack={false}
				actions={
					<>
						<KeyTooltip label="Selects" side="bottom">
							{isPhone ? (
								<Button
									variant="ghost"
									size="icon-lg"
									aria-label="Selects"
									render={<Link to={selectsPath(teamSlug)} />}
								>
									<ScissorsIcon />
								</Button>
							) : (
								<Button variant="secondary" size="sm" render={<Link to={selectsPath(teamSlug)} />}>
									<ScissorsIcon />
									Selects
								</Button>
							)}
						</KeyTooltip>
						{canEdit ? (
							<KeyTooltip label="New stringout" shortcut={formatShortcut("C")} side="bottom">
								{isPhone ? (
									<Button
										variant="ghost"
										size="icon-lg"
										aria-label="New stringout"
										onClick={() => setCreating(true)}
									>
										<PlusIcon />
									</Button>
								) : (
									<Button variant="primary" size="sm" onClick={() => setCreating(true)}>
										<PlusIcon />
										New stringout
									</Button>
								)}
							</KeyTooltip>
						) : null}
					</>
				}
			/>
			<PageBody width="fluid">{content}</PageBody>
			<NewStringoutDialog
				open={creating}
				onOpenChange={setCreating}
				onCreated={(id) => void navigate({ to: stringoutsPath(teamSlug, id) })}
			/>
		</>
	);
}

function NewStringoutDialog({
	open,
	onOpenChange,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated: (id: string) => void;
}) {
	const [name, setName] = useState("");
	const create = useCreateStringout();
	const trimmed = name.trim();
	return (
		<SheetDialog
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				if (!next) setName("");
			}}
			title="New stringout"
			description="Name it for the cut it feeds; add selects next."
			confirmLabel="Create stringout"
			confirmDisabled={trimmed.length === 0}
			pending={create.isPending}
			submitOnEnter
			onConfirm={() =>
				create.mutate(
					{ name: trimmed.slice(0, 200) },
					{
						onSuccess: (stringout) => {
							onOpenChange(false);
							setName("");
							onCreated(stringout.id);
						},
						onError: (error) => toastApiError("Couldn’t create the stringout", error),
					},
				)
			}
		>
			<SheetDialogField label="Name">
				{(id) => (
					<Input
						id={id}
						value={name}
						autoFocus
						autoComplete="off"
						maxLength={200}
						placeholder="Launch film pulls"
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
		</SheetDialog>
	);
}
