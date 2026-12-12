import { useState } from "react";
import { Disclosure } from "#/components/developer/disclosure.tsx";
import { DeliveryGlyph } from "#/components/developer/webhooks-page.tsx";
import { CopyIcon, KeyIcon, PencilSimpleIcon, TrashIcon } from "#/components/icons/icons.tsx";
import { CardList } from "#/components/kit/card-list.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import type { MenuItem } from "#/components/molecules/menu-items.tsx";
import { SettingsRail } from "#/components/molecules/settings-rail.tsx";
import { RowDetail, SettingsListRow } from "#/components/settings/settings-list-row.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { settingsRailGroups } from "#/components/settings/settings-sections.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Row, Specimen } from "./specimen.tsx";

/* Stream D's specimens: the settings rail (desktop rail, phone list), the
   settings list row in each of its states, and the form disclosure. */
export function SpecimensD() {
	return (
		<>
			<RailSpecimen />
			<ListRowSpecimen />
			<DisclosureSpecimen />
		</>
	);
}

const TEAM = "kitchen";

function RailSpecimen() {
	return (
		<Specimen
			title="Settings rail"
			description="Every settings page in one place, grouped Account, Team, Developers. Admin-only pages drop out for members. On a phone the same groups become the Settings page itself."
		>
			<Row label="Rail (desktop): an admin on API keys, a member on General">
				<div className="flex rounded-lg inset-ring inset-ring-border/40">
					<SettingsRail groups={settingsRailGroups(TEAM, true)} current="api-keys" />
				</div>
				<div className="flex rounded-lg inset-ring inset-ring-border/40">
					<SettingsRail groups={settingsRailGroups(TEAM, false)} current="general" />
				</div>
			</Row>
			<Row label="List (phone)">
				<div className="w-80 rounded-lg px-4 py-2 inset-ring inset-ring-border/40">
					<SettingsRail variant="list" groups={settingsRailGroups(TEAM, true)} current={null} />
				</div>
			</Row>
		</Specimen>
	);
}

const KEY_MENU: MenuItem[] = [
	{ label: "Edit", icon: <PencilSimpleIcon />, onSelect: () => {} },
	{ label: "Copy key ID", icon: <CopyIcon />, onSelect: () => {} },
	{ kind: "separator" },
	{ label: "Revoke", icon: <TrashIcon />, tone: "destructive", onSelect: () => {} },
];

function ListRowSpecimen() {
	const [open, setOpen] = useState(true);
	return (
		<Specimen
			title="Settings list row"
			description="52px, two lines: the name, then one line of facts. A right-aligned time or status, and a reserved ⋯ slot that shows on hover, focus and touch."
		>
			<div className="flex max-w-(--content-reading) flex-col gap-10">
				<Section title="Keys">
					<CardList>
						<SettingsListRow
							title="Render farm"
							titleAccessory={<span className="text-mini text-muted-foreground max-md:hidden">Uploader</span>}
							meta={<span className="font-mono">knm_a1B2c3D4…</span>}
							aside="2 min ago"
							menu={KEY_MENU}
						/>
						<SettingsListRow
							title="Review bot"
							titleAccessory={
								<StatusPill tone="warn" size="sm">
									Expires in 3 days
								</StatusPill>
							}
							meta="Reviewer · You · created 2 Dec"
							aside="Never used"
							menu={KEY_MENU}
						/>
						<SettingsListRow
							muted
							title="Old laptop"
							titleAccessory={
								<StatusPill tone="error" size="sm">
									Revoked
								</StatusPill>
							}
							meta="Full access · You · created 1 Nov"
							aside="8 Dec"
						/>
					</CardList>
				</Section>
				<Section title="Link rows">
					<CardList>
						<SettingsListRow
							to="/kitchen"
							title={<span className="font-mono text-small">hooks.example.com/kinema</span>}
							meta="Post new cuts to Slack · All events · All folders"
							aside={
								<span className="flex items-center gap-1.5">
									<DeliveryGlyph status={200} />
									<span className="font-mono">200</span>
									<span>· 4 min ago</span>
								</span>
							}
						/>
						<SettingsListRow
							to="/kitchen"
							muted
							title={<span className="font-mono text-small">ci.example.com/hook</span>}
							titleAccessory={
								<StatusPill tone="neutral" size="sm">
									Off
								</StatusPill>
							}
							meta="3 event types · 1 folder"
							aside={<span className="text-faint-foreground">No deliveries</span>}
						/>
					</CardList>
				</Section>
				<Section title="Expandable rows">
					<CardList>
						<SettingsListRow
							leading={<DeliveryGlyph status={500} />}
							title={<span className="font-mono text-small">video.ready</span>}
							titleAccessory={<KitTag>Test</KitTag>}
							meta="500 · attempt 2 · 812 ms · retrying in 4 min"
							aside="12 min ago"
							expanded={open}
							onExpandedChange={setOpen}
							detail={
								<RowDetail
									items={[
										{ label: "Status", value: 500 },
										{ label: "Error", value: "upstream timed out" },
										{ label: "Delivery", value: "dlv_01HZX4" },
									]}
								/>
							}
						/>
						<SettingsListRow
							leading={<DeliveryGlyph status={204} />}
							title={<span className="font-mono text-small">comment.created</span>}
							meta="204 · 96 ms"
							aside="1 h ago"
							expanded={false}
							onExpandedChange={() => {}}
							detail={<RowDetail items={[{ label: "Status", value: 204 }]} />}
						/>
					</CardList>
				</Section>
				<Section title="Empty and loading">
					<CardList empty="No active keys. Create one to call the API or connect an agent.">{[]}</CardList>
					<CardList aria-busy="true" aria-label="Loading">
						{[0, 1].map((row) => (
							<div key={row} className="flex h-13 items-center gap-4 px-4 max-md:px-3.5">
								<div className="flex min-w-0 flex-1 flex-col gap-2">
									<Skeleton className="h-3.5 w-40" />
									<Skeleton className="h-3 w-56 max-w-full" />
								</div>
								<Skeleton className="h-3 w-16" />
							</div>
						))}
					</CardList>
				</Section>
			</div>
		</Specimen>
	);
}

function DisclosureSpecimen() {
	const [open, setOpen] = useState(false);
	return (
		<Specimen
			title="Disclosure"
			description="Folds an advanced part of a form away, with a one-line summary of what’s inside."
		>
			<div className="flex max-w-md flex-col">
				<Disclosure label="Folder and IP limits" summary="Any folder" open={open} onOpenChange={setOpen}>
					<span className="flex items-center gap-2 text-small text-muted-foreground">
						<KeyIcon className="size-4" />
						The limits go here.
					</span>
				</Disclosure>
			</div>
		</Specimen>
	);
}
