import { useEffect } from "react";

const APP_NAME = "Kinema";

/* The tab title: "<title> · Kinema", or just "Kinema" while the title is
   unknown (a page still loading its name). */
export function useDocumentTitle(title: string | undefined) {
	useEffect(() => {
		document.title = title ? `${title} · ${APP_NAME}` : APP_NAME;
	}, [title]);
}
