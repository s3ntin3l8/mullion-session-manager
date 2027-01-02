// The shape of the server-persisted Settings blob (`AppSettings`) and the
// log-level vocabulary (issue #2715). settings.ts re-exports everything here, so
// every existing importer keeps its path. Types plus two constants:
// no defaults, no logic.

import { LOG_LEVELS, type LogLevel } from "../shared/constants.js";
export type { AppSettings } from "../shared/types.js";
export { LOG_LEVELS, type LogLevel };

// Singleton row id — see db/schema.ts's `settings` table doc comment.
export const SETTINGS_ROW_ID = 1;
