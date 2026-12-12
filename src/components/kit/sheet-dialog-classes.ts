import { cn } from "#/lib/utils.ts";

/* Class names behind kit/sheet-dialog.tsx, the one responsive dialog: the
   kit surface and the phone-sheet behaviour stock dialogs opt into. */

/* The phone sheet's edge: 32px top corners, square bottom, and the home
   indicator inset. Shared by every bottom sheet (dialogs, ui/sheet's bottom
   side, the mobile Select sheet, the thread panels' drawer). */
export const MOBILE_SHEET_EDGE_CLASS =
	"max-md:rounded-t-3xl max-md:rounded-b-none max-md:pb-[var(--kinema-safe-bottom)]";

/* The Drawer recipe every phone sheet shares (threads/mobile/MobileSheet):
   a heavy, opaque surface that settles in over 450ms on the settle curve and
   leaves in 300ms. Popups that scale on desktop slide instead below md, on
   translate alone: the panel stays solid while it travels, like a Vaul or
   iOS sheet. Under reduced motion the slide is gated off and the panel
   cross-fades instead.

   `phone-sheet` is a plain marker class (no styles of its own): the
   ui/dialog and ui/alert-dialog overlays use it to put their scrim on this
   clock below md, so scrim and sheet land together without every caller
   threading an overlay class. */
export const MOBILE_SHEET_SLIDE_CLASS =
	"phone-sheet motion-reduce:data-starting-style:opacity-0 motion-reduce:data-ending-style:opacity-0 max-md:transition-[opacity,translate] max-md:duration-(--duration-drawer) max-md:ease-settle max-md:data-ending-style:duration-(--duration-slow) max-md:data-starting-style:scale-100 max-md:data-ending-style:scale-100 motion-safe:max-md:data-starting-style:translate-y-full motion-safe:max-md:data-ending-style:translate-y-full motion-safe:max-md:data-starting-style:opacity-100 motion-safe:max-md:data-ending-style:opacity-100";

/* A phone sheet's scrim runs on its panel's clock, so both land together.
   Pair with `data-reduced-fade=""` on the element so it still cross-fades
   under reduced motion. */
export const MOBILE_SHEET_BACKDROP_MOTION_CLASS =
	"transition-opacity duration-(--duration-drawer) ease-settle data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--duration-slow)";

/* The Base UI Drawer pair (threads/mobile/MobileSheet, home/agents-sheet,
   home/page-parts): the swipe-driven scrim and a sheet that rises 450ms on
   the settle curve and leaves in the shared 300ms (scaled by swipe
   strength). Under reduced motion the sheet cross-fades in place instead of
   popping. Put `data-reduced-fade=""` on both elements so the global
   reduced-motion rule leaves their fades running. */
export const DRAWER_BACKDROP_MOTION_CLASS =
	"opacity-[calc(1-var(--drawer-swipe-progress,0))] transition-opacity duration-(--duration-drawer) ease-settle data-swiping:duration-0 data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-[calc(var(--drawer-swipe-strength,1)*var(--duration-slow))]";
export const DRAWER_POPUP_MOTION_CLASS =
	"[transform:translateY(var(--drawer-swipe-movement-y))] transition-transform duration-(--duration-drawer) ease-settle data-swiping:select-none data-starting-style:[transform:translateY(calc(100%-3rem+2px))] data-ending-style:[transform:translateY(calc(100%-3rem+2px))] data-ending-style:duration-[calc(var(--drawer-swipe-strength,1)*var(--duration-slow))] motion-reduce:transition-opacity motion-reduce:duration-(--duration-base) motion-reduce:ease-out motion-reduce:data-starting-style:[transform:none] motion-reduce:data-ending-style:[transform:none] motion-reduce:data-starting-style:opacity-0 motion-reduce:data-ending-style:opacity-0 motion-reduce:data-ending-style:duration-(--duration-fast)";

/* Docks a centred Base UI dialog popup to the bottom edge below md. */
const MOBILE_SHEET_POSITION = cn(
	"max-md:top-auto max-md:bottom-0 max-md:left-0 max-md:w-full max-md:max-w-none! max-md:max-h-[92dvh] max-md:translate-x-0 max-md:translate-y-0 max-md:overflow-y-auto max-md:overscroll-contain",
	MOBILE_SHEET_EDGE_CLASS,
	MOBILE_SHEET_SLIDE_CLASS,
);

/* Phone sheet anatomy: one recipe for every bottom sheet (sheet dialogs,
   ui/sheet's bottom side, the Select and Popover phone sheets, pickers).
   From the top edge:
   - a 36x5 grabber, 8px down, centred (PhoneSheetGrabber / SheetGrabber);
   - a 52px title row: the title3 role in semibold, with an optional 44px
     close target at its trailing edge (PhoneSheetHeader);
   - the content, which owns its own inset.
   Desktop popups show none of it. */
export const PHONE_SHEET_GRABBER_BAR_CLASS = "h-[5px] w-9 rounded-full bg-foreground/25";
export const PHONE_SHEET_HEADER_CLASS =
	"flex min-h-13 shrink-0 items-center justify-between gap-2 pr-1.5 pl-4";
export const PHONE_SHEET_TITLE_CLASS = "min-w-0 truncate text-title3 font-semibold text-foreground";
export const PHONE_SHEET_CLOSE_CLASS =
	"flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring [&_svg]:size-[18px]";

/* Stock dialog, phone sheet: position plus a drawn grabber (a pseudo-element
   with the PHONE_SHEET_GRABBER_BAR_CLASS geometry, so it never shifts the
   dialog's own grid). */
export const MOBILE_SHEET_CLASS = cn(
	MOBILE_SHEET_POSITION,
	"max-md:before:absolute max-md:before:top-2 max-md:before:left-1/2 max-md:before:h-[5px] max-md:before:w-9 max-md:before:-translate-x-1/2 max-md:before:rounded-full max-md:before:bg-foreground/25",
);

/* The kit dialog surface: 18px (xl) --card-panel card, 480px wide on desktop,
   lifted by elevation 4 without its inset lips (--shadow-dialog-flush), so
   the panel has no edge.
   Set another width with `[--sheet-dialog-width:640px]` so it wins over
   AlertDialog's size variants too. */
export const SHEET_DIALOG_CLASS = cn(
	"flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-y-auto overscroll-contain rounded-xl bg-card-panel p-0 shadow-(--shadow-dialog-flush) sm:max-w-[var(--sheet-dialog-width,480px)] data-[size=default]:sm:max-w-[var(--sheet-dialog-width,480px)]",
	MOBILE_SHEET_POSITION,
);

/* Dialog footer grammar: the commit key is Button `variant="default"`
   with DIALOG_PRIMARY_BUTTON_CLASS; in a confirm for an action that can't
   be undone it is `variant="destructive"` with DESTRUCTIVE_TINT_BUTTON_CLASS;
   Cancel is `variant="ghost"` with DIALOG_CANCEL_BUTTON_CLASS. All 32px
   (`size="sm"`).

   The destructive commit (Paper "Confirm dialog family"): the destructive
   wash deepened a step with a hairline ring, so the confirm reads firmer
   than a danger-zone row; never a solid red slab. */
export const DESTRUCTIVE_TINT_BUTTON_CLASS =
	"bg-destructive-ink/14 px-3.5 text-destructive-ink inset-ring inset-ring-destructive-ink/20 hover:bg-destructive-ink/20 focus-visible:bg-destructive-ink/20";

/* The commit key and quiet Cancel in a dialog footer: 32px, the Button's
   own radius. */
export const DIALOG_PRIMARY_BUTTON_CLASS = "px-3.5";
export const DIALOG_CANCEL_BUTTON_CLASS = "px-3 font-normal text-muted-foreground hover:text-foreground";
