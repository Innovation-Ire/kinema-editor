import type { ReactNode } from "react";
import {
	ArrowUpRightIcon,
	CircleIcon,
	CursorIcon,
	type IconProps,
	LineIcon,
	PaintBrushIcon,
	PencilSimpleIcon,
	SquareIcon,
	TextAaIcon,
} from "#/components/icons/icons.tsx";
import type { AnnotationShapeType } from "#shared/annotations.ts";

/* The drawing tools, their keys and glyphs. */

export type AnnotateTool = "select" | AnnotationShapeType;

export const TOOLS: {
	tool: AnnotateTool;
	label: string;
	shortcut: string;
	icon: (props: IconProps) => ReactNode;
}[] = [
	{
		tool: "select",
		label: "Select and move",
		shortcut: "V",
		icon: (props) => <CursorIcon weight="regular" {...props} />,
	},
	{
		tool: "pen",
		label: "Pen",
		shortcut: "P",
		icon: (props) => <PencilSimpleIcon weight="regular" {...props} />,
	},
	{
		tool: "arrow",
		label: "Arrow",
		shortcut: "A",
		icon: (props) => <ArrowUpRightIcon weight="regular" {...props} />,
	},
	{ tool: "line", label: "Line", shortcut: "L", icon: (props) => <LineIcon weight="regular" {...props} /> },
	{
		tool: "rect",
		label: "Rectangle",
		shortcut: "R",
		icon: (props) => <SquareIcon weight="regular" {...props} />,
	},
	{
		tool: "ellipse",
		label: "Ellipse",
		shortcut: "O",
		icon: (props) => <CircleIcon weight="regular" {...props} />,
	},
	{
		tool: "highlight",
		label: "Highlight",
		shortcut: "H",
		icon: (props) => <PaintBrushIcon weight="regular" {...props} />,
	},
	{ tool: "text", label: "Text", shortcut: "T", icon: (props) => <TextAaIcon weight="regular" {...props} /> },
];
