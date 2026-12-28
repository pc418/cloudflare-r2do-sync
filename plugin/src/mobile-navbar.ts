import type { App } from "obsidian";

/**
 * Points the phone's pinned ribbon button at this load of the plugin.
 *
 * Obsidian copies the callback of the ribbon item pinned to the bottom bar when its layout is
 * ready and when the user pins another one, and at no other time. After a plugin update the
 * button therefore keeps calling the unloaded copy until the app restarts. `mobileNavbar` is
 * undocumented, so it is probed: without it the button works again after a restart, as before.
 */
export function refreshPinnedRibbonItem(app: App): void {
  const { mobileNavbar } = app as unknown as {
    mobileNavbar?: { updateRibbonMenuItem?: () => void } | null;
  };
  if (typeof mobileNavbar?.updateRibbonMenuItem === "function") mobileNavbar.updateRibbonMenuItem();
}
