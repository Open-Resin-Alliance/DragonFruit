/**
 * Translated strings for the Settings dialog that carry an interpolated value.
 *
 * These live at module level on purpose. React Compiler renames locals inside
 * components and hooks before the Lingui macro derives the message id, so an
 * interpolation written inside a component ends up with an id the compiled
 * catalogue does not contain and prints the raw `{placeholder}` in production
 * builds. Module-level helpers are outside React Compiler's reach, so their ids
 * stay stable. See "i18n / Lingui — interpolation gotcha" in AGENTS.md.
 */

import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';

type Translate = (descriptor: MessageDescriptor) => string;

/** Version chip on the About tab, e.g. "Version 0.3.3". */
export function formatSettingsVersionChip(version: string, translate: Translate): string {
  return translate(msg`Version ${version}`);
}

/** Build channel badge on the About tab, e.g. "PREVIEW Build". */
export function formatBuildChannelLabel(channel: string, translate: Translate): string {
  return translate(msg`${channel} Build`);
}

/** Alert shown when exporting a custom theme profile fails. */
export function formatThemeExportFailure(reason: string, translate: Translate): string {
  return translate(msg`Failed to export theme profile. ${reason}`);
}

/** Alert shown when importing a custom theme profile fails. */
export function formatThemeImportFailure(reason: string, translate: Translate): string {
  return translate(msg`Failed to import theme profile. ${reason}`);
}
