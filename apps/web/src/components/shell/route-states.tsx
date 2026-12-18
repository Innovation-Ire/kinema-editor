import { FilmSlateIcon } from "@phosphor-icons/react";
import { type ErrorComponentProps, Link, useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ArrowClockwiseIcon, WarningIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "#/components/ui/empty.tsx";
import { LoadingState } from "#/components/ui/loading-state.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";

/* Whole-page states shared by the shell's routes: loading (revealed only
   after the delay, so a fast load shows nothing), errors with a retry, and
   not found. */

export function RoutePending() {
	return (
		<div className="flex h-dvh w-full bg-tray">
			<LoadingState key="loading" />
		</div>
	);
}

export function PageState({
	icon,
	title,
	description,
	action,
}: {
	icon: ReactNode;
	title: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
}) {
	return (
		<Empty layout="page">
			<EmptyHeader>
				<EmptyMedia variant="icon">{icon}</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				{description ? <EmptyDescription>{description}</EmptyDescription> : null}
			</EmptyHeader>
			{action ? <EmptyContent>{action}</EmptyContent> : null}
		</Empty>
	);
}

export function errorText(error: unknown) {
	if (error instanceof ApiRequestError && error.status >= 500)
		return "The server had a problem. Try again in a moment.";
	if (error instanceof Error && error.message) return error.message;
	return "Something went wrong. Try again in a moment.";
}

/* An error inside a page, with a retry that refetches. */
export function PageError({
	error,
	onRetry,
	retrying,
}: {
	error: unknown;
	onRetry: () => void;
	retrying?: boolean;
}) {
	if (error instanceof ApiRequestError && error.code === "standalone_unsupported")
		return <PageState icon={<WarningIcon />} title="Unavailable on this host" />;
	return (
		<PageState
			icon={<WarningIcon />}
			title="Couldn’t load this page"
			description={errorText(error)}
			action={
				<Button variant="secondary" onClick={onRetry} disabled={retrying}>
					<ArrowClockwiseIcon />
					Try again
				</Button>
			}
		/>
	);
}

export function RouteError({ error, reset }: ErrorComponentProps) {
	const router = useRouter();
	useDocumentTitle("Couldn’t load");
	return (
		<div className="flex min-h-dvh w-full flex-col bg-card">
			<PageError
				error={error}
				onRetry={() => {
					reset();
					void router.invalidate();
				}}
			/>
		</div>
	);
}

export function RouteNotFound() {
	useDocumentTitle("Not found");
	return (
		<div className="flex min-h-full w-full flex-1 flex-col bg-card">
			<PageState
				icon={<FilmSlateIcon />}
				title="Nothing here"
				description="This page doesn’t exist, or it was moved or deleted."
				action={
					<Button variant="secondary" render={<Link to="/" />}>
						Go home
					</Button>
				}
			/>
		</div>
	);
}

export function NoTeams() {
	useDocumentTitle("No team");
	return (
		<div className="flex min-h-dvh w-full flex-col bg-card">
			<PageState
				icon={<FilmSlateIcon />}
				title="You’re not on a team yet"
				description="Ask an admin to add you to the team, then reload this page."
			/>
		</div>
	);
}
