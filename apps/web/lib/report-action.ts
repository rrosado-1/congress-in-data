/**
 * The Turnstile action the report form's widget sends, and that /api/report insists on.
 * Kept apart from lib/report.ts, which is server-only (node:crypto), so the form can import it.
 */
export const REPORT_TURNSTILE_ACTION = "report";
