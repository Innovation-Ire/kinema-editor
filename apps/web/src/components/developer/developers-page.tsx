import { Link } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";

import { MagnifyingGlassIcon, OpenExternalIcon } from "#/components/icons/icons.tsx";
import { CardGroupLabel, CardLane, CardList, CardRow } from "#/components/kit/card-list.tsx";
import { KitTag, SectionHeader } from "#/components/kit/section-header.tsx";
import { StatusPill, type StatusTone } from "#/components/kit/status.tsx";
import { PropertyList } from "#/components/molecules/property-list.tsx";
import { SettingsPage } from "#/components/settings/settings-page.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { settingsSectionPath } from "#/components/settings/settings-sections.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "#/components/ui/input-group.tsx";
import { type HttpMethod, OPERATIONS } from "#shared/operations.ts";
import { API_BASE_URL, API_HOST, MCP_URL } from "./format.ts";
import { CodeBlock } from "./secret-reveal.tsx";
import { claudeCodeCommand, mcpJsonConfig } from "./snippets.ts";

/* Settings → Developers → Reference: where the API lives, how a key
   authenticates, MCP and command line setup, errors and limits, and every
   endpoint with the scope it needs (shared/operations.ts, the same table the
   Worker enforces). Code blocks sit straight in their sections, never in a
   card. */

const KEY_PLACEHOLDER = "<your key>";

const AREA_LABEL: Record<string, string> = {
	me: "Identity",
	whoami: "Identity",
	teams: "Team",
	members: "Team",
	folders: "Folders",
	search: "Folders",
	rawClips: "Folders",
	videos: "Videos",
	uploads: "Uploads",
	media: "Media",
	comments: "Comments",
	rooms: "Realtime",
	events: "Events",
	webhooks: "Webhooks",
	keys: "API keys",
	audit: "Audit log",
};

const METHOD_TONE: Record<HttpMethod, StatusTone> = {
	GET: "info",
	POST: "ok",
	PATCH: "warn",
	PUT: "warn",
	DELETE: "error",
};

type Operation = (typeof OPERATIONS)[number];

function areaOf(operation: Operation) {
	const prefix = operation.id.split(".")[0] ?? operation.id;
	return AREA_LABEL[prefix] ?? prefix;
}

export function DevelopersPage({ teamSlug }: { teamSlug: string }) {
	return (
		<SettingsPage
			section="developers"
			teamSlug={teamSlug}
			description="Everything the web app does, the API does too, with a key scoped to exactly what it needs."
		>
			<Section title="Connect">
				<PropertyList
					items={[
						{
							label: "API",
							value: API_BASE_URL,
							mono: true,
							action: (
								<CopyButton
									value={API_BASE_URL}
									variant="ghost"
									size="xs"
									aria-label="Copy the API base URL"
									className="max-md:h-10"
								/>
							),
						},
						{
							label: "MCP server",
							value: MCP_URL,
							mono: true,
							action: (
								<CopyButton
									value={MCP_URL}
									variant="ghost"
									size="xs"
									aria-label="Copy the MCP server URL"
									className="max-md:h-10"
								/>
							),
						},
						{ label: "Authentication", value: "Authorization: Bearer knm_…", mono: true },
						{
							label: "OpenAPI",
							value: <ExternalLink href={`${API_HOST}/openapi.json`}>openapi.json</ExternalLink>,
						},
						{
							label: "For agents",
							value: <ExternalLink href={`${API_HOST}/llms.txt`}>llms.txt</ExternalLink>,
						},
						{
							label: "Keys",
							value: (
								<Link
									to={settingsSectionPath(teamSlug, "api-keys")}
									className="text-foreground underline decoration-foreground/35 underline-offset-[3px] hover:decoration-foreground"
								>
									Create one in API keys
								</Link>
							),
						},
					]}
				/>
				<p className="text-small text-pretty text-muted-foreground">
					A key acts as the person who made it, limited to its scopes, folders and IPs, and never beyond that
					person’s role.
				</p>
			</Section>

			<Section
				title="Use Kinema from an agent"
				description="The MCP server offers every endpoint below as a tool, with the same key and scopes. A reviewer agent needs only the Reviewer preset."
			>
				<CodeBlock label="Claude Code" code={claudeCodeCommand(KEY_PLACEHOLDER)} />
				<CodeBlock label="Any MCP client (JSON config)" code={mcpJsonConfig(KEY_PLACEHOLDER)} />
			</Section>

			<Section
				title="Command line"
				description="For camera originals and long exports, the kinema command line tool is faster than the browser. A 1080p review copy goes up first, then the original follows."
			>
				{CLI_STEPS.map((step) => (
					<CodeBlock key={step.label} label={step.label} code={step.code} />
				))}
				<p className="text-small text-pretty text-muted-foreground">
					The folder id is the last part of the folder’s address. If an upload stops, run the same command
					again: it picks up where it left off. S-Log3 review copies get your LUT automatically.
				</p>
			</Section>

			<Section title="Errors and limits">
				<PropertyList
					items={[
						{ label: "Errors", value: "{ error: { code, message } }", mono: true },
						{ label: "Rate limits", value: "429 rate_limited + Retry-After", mono: true },
						{ label: "Retries", value: "Idempotency-Key on POST, kept 24 h", mono: true },
					]}
				/>
			</Section>

			<EndpointReference />
		</SettingsPage>
	);
}

/* The kinema command line tool (apps/cli/README.md), step by step. */
const CLI_STEPS: { label: string; code: string }[] = [
	{ label: "Sign in once", code: `export KINEMA_SERVER=${window.location.origin}\nkinema login` },
	{ label: "Upload", code: "kinema upload <file> --project <folder id>" },
	{ label: "Set your LUT for log footage", code: "kinema lut set <file.cube>" },
];

function ExternalLink({ href, children }: { href: string; children: string }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer"
			className="inline-flex items-center gap-1 font-mono text-mini text-foreground underline decoration-foreground/35 underline-offset-[3px] hover:decoration-foreground"
		>
			{children}
			<OpenExternalIcon aria-hidden className="size-3 text-muted-foreground" />
		</a>
	);
}

function EndpointReference() {
	const [query, setQuery] = useState("");
	const deferred = useDeferredValue(query.trim().toLowerCase());
	const matches = OPERATIONS.filter((operation) => {
		if (!deferred) return true;
		return [operation.id, operation.method, `/api${operation.path}`, operation.scope, operation.summary]
			.join(" ")
			.toLowerCase()
			.includes(deferred);
	});
	const groups = new Map<string, Operation[]>();
	for (const operation of matches) {
		const area = areaOf(operation);
		groups.set(area, [...(groups.get(area) ?? []), operation]);
	}
	return (
		<section className="flex min-w-0 flex-col gap-3">
			<SectionHeader
				title="Endpoints"
				description={`${OPERATIONS.length} operations. Each needs exactly one scope.`}
				className="max-md:flex-col max-md:items-stretch max-md:gap-3"
				action={
					<InputGroup size="sm" className="w-64 max-md:w-full">
						<InputGroupAddon>
							<MagnifyingGlassIcon />
						</InputGroupAddon>
						<InputGroupInput
							type="search"
							value={query}
							placeholder="Filter by path, scope or name"
							aria-label="Filter endpoints"
							onChange={(event) => setQuery(event.target.value)}
						/>
					</InputGroup>
				}
			/>
			<CardList divided={false} empty={`No endpoint matches “${query.trim()}”`}>
				{[...groups].map(([area, operations]) => (
					<div key={area} className="flex flex-col border-border/40 not-first:border-t">
						<CardGroupLabel>{area}</CardGroupLabel>
						{operations.map((operation) => (
							<CardRow
								key={operation.id}
								layout="table"
								className="h-auto min-h-14 py-2 max-md:flex-wrap max-md:gap-x-3 max-md:gap-y-1 max-md:pr-3.5 max-md:pl-3.5"
								label={
									<span className="flex min-w-0 items-center gap-2">
										<StatusPill
											tone={METHOD_TONE[operation.method]}
											size="sm"
											className="w-12 justify-center font-mono"
										>
											{operation.method}
										</StatusPill>
										<span className="truncate font-mono">/api{operation.path}</span>
									</span>
								}
								hint={operation.summary}
							>
								<CardLane width={176} className="max-md:w-auto! max-md:ps-14">
									<span className="flex items-center gap-1.5">
										<span className="truncate font-mono text-mini text-foreground">{operation.scope}</span>
										{"minRole" in operation ? <KitTag>{operation.minRole}</KitTag> : null}
									</span>
								</CardLane>
							</CardRow>
						))}
					</div>
				))}
			</CardList>
		</section>
	);
}
