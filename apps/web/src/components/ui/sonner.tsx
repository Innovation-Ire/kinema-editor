import { Toaster as Sonner, type ToasterProps } from "sonner";
import { CheckIcon, InfoIcon, WarningIcon, WarningOctagonIcon, XIcon } from "#/components/icons/icons.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";

import { useTheme } from "#/lib/theme.tsx";
import "./toast.css";

const Toaster = ({ ...props }: ToasterProps) => {
	const { resolvedTheme } = useTheme();

	return (
		<Sonner
			theme={resolvedTheme}
			className="toaster group"
			closeButton
			icons={{
				success: <CheckIcon className="size-4" weight="bold" />,
				info: <InfoIcon className="size-4" />,
				warning: <WarningIcon className="size-4" />,
				error: <WarningOctagonIcon className="size-4" />,
				loading: <PixelStatusGlyph status="working" size={16} />,
				close: <XIcon className="size-4" />,
			}}
			style={
				{
					"--normal-bg": "var(--popover)",
					"--normal-text": "var(--popover-foreground)",
					"--normal-border": "var(--border)",
					"--border-radius": "12px",
				} as React.CSSProperties
			}
			toastOptions={{
				classNames: {
					toast: "kinema-toast",
					title: "kinema-toast-title",
					description: "kinema-toast-description",
					content: "kinema-toast-content",
					icon: "kinema-toast-icon",
					actionButton: "kinema-toast-action",
					cancelButton: "kinema-toast-cancel",
					closeButton: "kinema-toast-close",
				},
			}}
			{...props}
		/>
	);
};

export { Toaster };
