import { createFileRoute } from "@tanstack/react-router";
import { KitTag, SectionHeader } from "#/components/kit/section-header.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "#/components/ui/breadcrumb.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { TooltipProvider } from "#/components/ui/tooltip-provider.tsx";
import { SpecimensA } from "#/kitchen/specimens-a.tsx";
import { AnnotationSpecimen } from "#/kitchen/specimens-annotations.tsx";
import { SpecimensC } from "#/kitchen/specimens-c.tsx";
import { SpecimensD } from "#/kitchen/specimens-d.tsx";
import { SpecimensE } from "#/kitchen/specimens-e.tsx";
import { PlayerSpecimens } from "#/kitchen/specimens-player.tsx";
import { PrimitiveSpecimens } from "#/kitchen/specimens-primitives.tsx";
import { ReviewSpecimens } from "#/kitchen/specimens-review.tsx";
import { FeatureSpecimens } from "#/kitchen/specimens-video-features.tsx";
import { DARK_PALETTE_LABELS, DARK_PALETTES, type Theme, useTheme } from "#/lib/theme.tsx";

export const Route = createFileRoute("/kitchen")({
	component: Kitchen,
});

/* The design-system specimen: every ported primitive, the type roles, the
   colour roles and the surfaces, then each stream's molecules
   (apps/web/src/kitchen/specimens-{a,c,d,e}.tsx; stream B's are
   specimens-{player,review,video-features,annotations}.tsx), for
   eyeballing in both themes. */

function Kitchen() {
	return (
		<TooltipProvider>
			<main className="mx-auto flex w-full max-w-5xl flex-col gap-12 px-page-gutter py-10 max-md:px-page-gutter-phone">
				<KitchenHeader />
				<PrimitiveSpecimens />
				<SpecimensA />
				<PlayerSpecimens />
				<ReviewSpecimens />
				<FeatureSpecimens />
				<AnnotationSpecimen />
				<SpecimensC />
				<SpecimensD />
				<SpecimensE />
			</main>
		</TooltipProvider>
	);
}

function KitchenHeader() {
	const { theme, resolvedTheme, setTheme } = useTheme();
	return (
		<header className="flex flex-col gap-4">
			<Breadcrumb>
				<BreadcrumbList>
					<BreadcrumbItem>
						<BreadcrumbLink href="/">Kinema</BreadcrumbLink>
					</BreadcrumbItem>
					<BreadcrumbSeparator />
					<BreadcrumbItem>
						<BreadcrumbPage>Kitchen</BreadcrumbPage>
					</BreadcrumbItem>
				</BreadcrumbList>
			</Breadcrumb>
			<SectionHeader
				level="page"
				className="max-md:flex-col max-md:gap-4"
				title="Kitchen"
				description="The design system: every primitive, type role, colour and surface."
				badge={<KitTag>{resolvedTheme}</KitTag>}
				action={
					<div className="flex items-center gap-toolbar">
						<SegmentedControl
							aria-label="Theme"
							value={theme === "light" || theme === "dark" || theme === "system" ? theme : "dark"}
							onValueChange={(value) => setTheme(value)}
							options={[
								{ value: "dark", label: "Dark" },
								{ value: "light", label: "Light" },
								{ value: "system", label: "System" },
							]}
						/>
						<Select
							value={DARK_PALETTES.includes(theme as never) ? theme : null}
							onValueChange={(value) => {
								if (value) setTheme(value as Theme);
							}}
						>
							<SelectTrigger size="sm" className="w-36">
								<SelectValue placeholder="Dark palette" />
							</SelectTrigger>
							<SelectContent>
								{DARK_PALETTES.map((palette) => (
									<SelectItem key={palette} value={palette}>
										{DARK_PALETTE_LABELS[palette]}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				}
			/>
		</header>
	);
}
