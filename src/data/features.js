// Feature switches (build-time constants).

/**
 * Daily tracking: the 今日記錄 and 趨勢 pages (meals, water, medication ticks, exercise, day summary),
 * plus everything derived from them in the clinic report and the AI lab evaluation.
 * Off since 2026-12-21: AI food estimates were not accurate enough to be useful, so the app records lab
 * reports (and weight) only. Existing day records are kept, synced and exported; set to true to bring the
 * pages back.
 */
export const DAILY_TRACKING = false
