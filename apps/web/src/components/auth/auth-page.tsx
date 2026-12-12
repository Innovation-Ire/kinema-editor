import type { ReactNode } from "react";
import { FilmStripIcon } from "#/components/icons/icons.tsx";
import { FieldError } from "#/components/ui/field.tsx";
import { ApiRequestError } from "#/lib/api.ts";
import { apiErrorText } from "#/lib/api-errors.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";

/* The frame of the signed-out pages (sign in, set up, accept an invite):
   one narrow column centred on the tray, the mark, a title3 heading, one
   line under it, then the page's form. Built-in sign-in only. */
export function AuthPage({
	title,
	documentTitle,
	description,
	children,
	footer,
}: {
	title: ReactNode;
	documentTitle: string;
	description?: ReactNode;
	children?: ReactNode;
	footer?: ReactNode;
}) {
	useDocumentTitle(documentTitle);
	return (
		<main className="flex min-h-dvh w-full items-center justify-center bg-tray px-4 py-12">
			<div className="flex w-full max-w-sm flex-col gap-8">
				<div className="flex flex-col items-center gap-3 text-center">
					<span className="flex size-10 items-center justify-center rounded-xl bg-card text-foreground shadow-(--elevation-1) [&_svg]:size-5">
						<FilmStripIcon />
					</span>
					<h1 className="text-title3 font-semibold text-balance text-foreground">{title}</h1>
					{description ? (
						<p className="text-regular text-balance text-muted-foreground">{description}</p>
					) : null}
				</div>
				{children}
				{footer ? <p className="text-center text-small text-muted-foreground">{footer}</p> : null}
			</div>
		</main>
	);
}

/* A failed sign-in, setup or accept, in the form: the server's sentence
   (it names the field or the reason), not the generic toast text. */
export function AuthFormError({ error }: { error: unknown }) {
	if (!error) return null;
	const text =
		error instanceof ApiRequestError && error.status < 500
			? error.message.replace(/^[a-zA-Z]+: /, "")
			: apiErrorText(error);
	return <FieldError>{text}</FieldError>;
}
