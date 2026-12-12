import { Checkbox } from "#/components/ui/checkbox.tsx";
import { Label } from "#/components/ui/label.tsx";
import { SCOPES, type Scope } from "#shared/api.ts";
import { SCOPE_AREAS, scopeInfo, sortScopes } from "./scopes.ts";

/* Every scope, grouped by area, each with what it allows. A scope the
   key can't have (the owner's role, or an edit that would widen the key)
   is disabled with its reason on the second line. */
export function ScopeChecklist({
	value,
	onChange,
	blockedReason,
}: {
	value: readonly Scope[];
	onChange: (scopes: Scope[]) => void;
	/* Why a scope can't be chosen, or null when it can. */
	blockedReason: (scope: Scope) => string | null;
}) {
	const chosen = new Set(value);
	const set = (scope: Scope, checked: boolean) => {
		const next = new Set(chosen);
		if (checked) next.add(scope);
		else next.delete(scope);
		onChange(sortScopes(next));
	};
	return (
		<div className="grid gap-x-6 gap-y-4 rounded-xl bg-card px-4 py-3.5 inset-ring inset-ring-border/40 md:grid-cols-2">
			{SCOPE_AREAS.map(({ area, label }) => {
				const scopes = SCOPES.filter((scope) => scopeInfo(scope).area === area);
				if (scopes.length === 0) return null;
				return (
					<fieldset key={area} className="flex min-w-0 flex-col gap-2">
						<legend className="mb-1 text-mini font-medium text-muted-foreground">{label}</legend>
						{scopes.map((scope) => {
							const reason = blockedReason(scope);
							/* A blocked scope the key already has stays checked, so
							   unticking it is still possible (narrowing). */
							const disabled = reason !== null && !chosen.has(scope);
							return (
								<Label key={scope} className="items-start gap-2.5 font-normal">
									<Checkbox
										checked={chosen.has(scope)}
										disabled={disabled}
										onCheckedChange={(checked) => set(scope, checked)}
										className="mt-0.5"
									/>
									<span className="flex min-w-0 flex-col gap-0.5">
										{/* Inherits the label's ink, which recedes when disabled. */}
										<span className="text-regular">{scopeInfo(scope).description}</span>
										<span className="text-mini text-muted-foreground">
											<span className="font-mono">{scope}</span>
											{disabled && reason ? ` · ${reason}` : null}
										</span>
									</span>
								</Label>
							);
						})}
					</fieldset>
				);
			})}
		</div>
	);
}
