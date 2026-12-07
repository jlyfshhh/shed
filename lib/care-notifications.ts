// Phone notifications for care that is due, sent through ntfy.
//
// Shed is a self-hosted web app on a home network, usually reached over plain
// HTTP, so browser web push (which needs HTTPS) is out. Instead Shed POSTs to an
// ntfy server — ntfy.sh by default, or a self-hosted one — on a random,
// unguessable topic, and each keeper subscribes to that topic once in the free
// ntfy phone app. Bask uses the same approach, so a household running both has
// one app on the phone for every animal-room alert.
//
// Two messages a day, both opt-in through Settings:
//   • a morning summary of what is due today plus anything overdue, and
//   • an evening nudge listing what is still not done (sent only if something is).
//
// The container's entrypoint calls the tick route every few minutes; everything
// here is idempotent, so extra ticks, restarts and a second worker never send a
// message twice in one day.
import { isActionableTodayDisplayTask, TODAY_DISPLAY_TASKS_SQL } from "./display-feed.ts";
import { overdueStartDate } from "./care-schedule.ts";

export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
export const DEFAULT_MORNING_HOUR = 8;
export const DEFAULT_EVENING_HOUR = 19;
/** ntfy rejects message bodies over 4096 bytes; leave room for multi-byte names. */
const MAX_BODY_CHARS = 3000;

export type NotificationSettings = {
  enabled: boolean;
  server: string;
  topic: string;
  /** Local hour (0–23) the morning summary goes out. */
  morningHour: number;
  /** Local hour (0–23) of the evening nudge, or null for no evening nudge. */
  eveningHour: number | null;
  /** Where tapping a notification opens Shed, learned from the browser that saved the settings. */
  appUrl: string | null;
};

export type DigestTask = { animalName: string; title: string; dueDate: string };
export type NotificationKind = "morning" | "evening";
export type Notification = { title: string; message: string; tags: string[]; priority: number };

const KEYS = {
  enabled: "notify_enabled",
  server: "notify_server",
  topic: "notify_topic",
  morningHour: "notify_morning_hour",
  eveningHour: "notify_evening_hour",
  appUrl: "notify_app_url",
  lastMorning: "notify_last_morning",
  lastEvening: "notify_last_evening",
} as const;

// ── Settings ────────────────────────────────────────────────────────────────

export function normalizeHour(value: unknown): number | null {
  const hour = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof hour === "number" && Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

/** An http(s) origin with no path, credentials or query — or null. */
export function normalizeServer(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function generateTopic(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `shed-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function settingsFromRows(rows: Record<string, string | undefined>): NotificationSettings {
  const evening = rows[KEYS.eveningHour];
  return {
    enabled: rows[KEYS.enabled] === "1",
    server: normalizeServer(rows[KEYS.server]) ?? DEFAULT_NTFY_SERVER,
    topic: rows[KEYS.topic] ?? "",
    morningHour: normalizeHour(rows[KEYS.morningHour]) ?? DEFAULT_MORNING_HOUR,
    // An empty stored value is a deliberate "off"; a missing one is the default.
    eveningHour: evening === undefined ? DEFAULT_EVENING_HOUR : normalizeHour(evening),
    appUrl: normalizeServer(rows[KEYS.appUrl]),
  };
}

async function readRows(db: D1Database): Promise<Record<string, string>> {
  const result = await db.prepare("SELECT key, value FROM app_settings WHERE key LIKE 'notify\\_%' ESCAPE '\\'").all<{ key: string; value: string }>();
  return Object.fromEntries(result.results.map((row) => [row.key, row.value]));
}

async function putSetting(db: D1Database, key: string, value: string) {
  await db.prepare(
    "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).bind(key, value).run();
}

/** Current settings, creating the private topic the first time anyone looks. */
export async function readNotificationSettings(db: D1Database): Promise<NotificationSettings> {
  const settings = settingsFromRows(await readRows(db));
  if (!settings.topic) {
    settings.topic = generateTopic();
    await putSetting(db, KEYS.topic, settings.topic);
  }
  return settings;
}

export async function saveNotificationSettings(
  db: D1Database,
  update: Partial<Omit<NotificationSettings, "topic">> & { newTopic?: boolean },
): Promise<NotificationSettings> {
  if (update.enabled !== undefined) await putSetting(db, KEYS.enabled, update.enabled ? "1" : "0");
  if (update.server !== undefined) await putSetting(db, KEYS.server, update.server);
  if (update.morningHour !== undefined) await putSetting(db, KEYS.morningHour, String(update.morningHour));
  if (update.eveningHour !== undefined) await putSetting(db, KEYS.eveningHour, update.eveningHour === null ? "" : String(update.eveningHour));
  if (update.appUrl) await putSetting(db, KEYS.appUrl, update.appUrl);
  if (update.newTopic) await putSetting(db, KEYS.topic, generateTopic());
  return readNotificationSettings(db);
}

export function subscribeUrl(settings: NotificationSettings): string {
  return `${settings.server}/${settings.topic}`;
}

// ── Timing ──────────────────────────────────────────────────────────────────

export function hourInTimeZone(timeZone: string, now = new Date()): number {
  try {
    const hour = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" })
      .formatToParts(now).find((part) => part.type === "hour")?.value;
    return Number(hour) % 24;
  } catch {
    return now.getUTCHours();
  }
}

/**
 * Which message, if any, this tick should send. The morning summary is only
 * worth sending before the evening nudge would replace it — if Shed was down
 * all day, a "here's your day" at 9 PM is noise, so the evening nudge wins.
 */
export function notificationDue(
  settings: Pick<NotificationSettings, "morningHour" | "eveningHour">,
  hour: number,
  today: string,
  last: { morning: string | null; evening: string | null },
): NotificationKind | null {
  const { morningHour, eveningHour } = settings;
  if (eveningHour !== null && eveningHour > morningHour && hour >= eveningHour) {
    return last.evening === today ? null : "evening";
  }
  if (hour >= morningHour && last.morning !== today) return "morning";
  return null;
}

/** Why a pair of hours can't be saved, or null when they can. */
export function invalidHours(morningHour: number, eveningHour: number | null): string | null {
  if (eveningHour !== null && eveningHour <= morningHour) return "The evening reminder has to come after the morning summary.";
  return null;
}

// ── Message text ────────────────────────────────────────────────────────────

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** Collapse "Feed — Achilles", "Feed — Ares" into one "Feed: Achilles, Ares" line. */
export function groupDigestLines(tasks: readonly DigestTask[]): string[] {
  const byTitle = new Map<string, string[]>();
  for (const task of tasks) {
    const names = byTitle.get(task.title) ?? [];
    if (!names.includes(task.animalName)) names.push(task.animalName);
    byTitle.set(task.title, names);
  }
  return [...byTitle].map(([title, names]) => `• ${title}: ${names.join(", ")}`);
}

function fitLines(lines: string[], budget: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const [index, line] of lines.entries()) {
    if (used + line.length + 1 > budget) {
      kept.push(`…and ${lines.length - index} more in Shed`);
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept;
}

export function buildNotification(kind: NotificationKind, today: readonly DigestTask[], overdue: readonly DigestTask[]): Notification | null {
  const todayLines = groupDigestLines(today);
  const overdueLines = groupDigestLines(overdue);

  if (kind === "evening") {
    if (!today.length && !overdue.length) return null;
    const lines = [...todayLines, ...(overdueLines.length ? ["", "Still overdue:", ...overdueLines] : [])];
    return {
      title: `${plural(today.length + overdue.length, "care task")} still to do`,
      message: fitLines(lines, MAX_BODY_CHARS).join("\n"),
      tags: ["hourglass_flowing_sand"],
      priority: 3,
    };
  }

  if (!today.length && !overdue.length) {
    return { title: "No care due today", message: "Nothing on the list. Enjoy the day.", tags: ["white_check_mark"], priority: 2 };
  }
  const lines = [
    ...(todayLines.length ? todayLines : ["Nothing new due today."]),
    ...(overdueLines.length ? ["", `Overdue (${overdue.length}):`, ...overdueLines] : []),
  ];
  const title = today.length
    ? `${plural(today.length, "care task")} today${overdue.length ? ` + ${overdue.length} overdue` : ""}`
    : `${plural(overdue.length, "overdue care task")}`;
  return {
    title,
    message: fitLines(lines, MAX_BODY_CHARS).join("\n"),
    tags: [overdue.length ? "warning" : "lizard"],
    priority: overdue.length ? 4 : 3,
  };
}

// ── Data ────────────────────────────────────────────────────────────────────

/** Today's still-actionable care and the overdue backlog — the same rules as the room display. */
export async function loadDigest(db: D1Database, today: string, careStartDate: string | null) {
  const todayResult = await db.prepare(TODAY_DISPLAY_TASKS_SQL).bind(today, today).all<DigestTask & {
    complete: number; outcome: string | null; missedAt: string | null; skippedAt: string | null;
  }>();
  const overdueResult = await db.prepare(
    "SELECT a.name AS animalName, t.title, t.due_date AS dueDate FROM care_tasks t JOIN animals a ON a.id=t.animal_id LEFT JOIN care_schedules s ON s.id = t.schedule_id LEFT JOIN husbandry_events e ON e.task_id=t.id AND e.due_date=t.due_date AND e.voided_at IS NULL WHERE a.active = 1 AND a.brumating = 0 AND date(t.due_date, '+' || COALESCE(s.grace_days, 0) || ' days') < ? AND t.due_date >= ? AND e.id IS NULL AND t.missed_at IS NULL AND t.skipped_at IS NULL ORDER BY t.due_date DESC, a.name, t.title",
  ).bind(today, overdueStartDate(today, careStartDate)).all<DigestTask>();
  return {
    today: todayResult.results.filter(isActionableTodayDisplayTask),
    overdue: overdueResult.results,
  };
}

// ── Sending ─────────────────────────────────────────────────────────────────

export async function publish(settings: NotificationSettings, notification: Notification, fetcher: typeof fetch = fetch) {
  // JSON publishing keeps animal names with accents or emoji intact; ntfy
  // header values must be plain ASCII.
  const response = await fetcher(settings.server, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      topic: settings.topic,
      title: notification.title,
      message: notification.message,
      tags: notification.tags,
      priority: notification.priority,
      ...(settings.appUrl ? { click: settings.appUrl } : {}),
    }),
  });
  if (!response.ok) throw new Error(`ntfy answered ${response.status}`);
}

/**
 * Claim today's slot for one kind of message. Only the caller that actually
 * changes the stored date sends, so two overlapping ticks cannot both send.
 */
async function claim(db: D1Database, kind: NotificationKind, today: string): Promise<{ claimed: boolean; previous: string | null }> {
  const key = kind === "morning" ? KEYS.lastMorning : KEYS.lastEvening;
  const before = await db.prepare("SELECT value FROM app_settings WHERE key = ?").bind(key).first<{ value: string }>();
  const result = await db.prepare(
    "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE app_settings.value <> excluded.value",
  ).bind(key, today).run();
  return { claimed: Number(result.meta?.changes ?? 0) > 0, previous: before?.value ?? null };
}

async function release(db: D1Database, kind: NotificationKind, previous: string | null) {
  const key = kind === "morning" ? KEYS.lastMorning : KEYS.lastEvening;
  if (previous === null) await db.prepare("DELETE FROM app_settings WHERE key = ?").bind(key).run();
  else await putSetting(db, key, previous);
}

export async function runNotificationTick(
  db: D1Database,
  options: { today: string; hour: number; careStartDate: string | null; fetcher?: typeof fetch },
): Promise<{ sent: NotificationKind | null; reason?: string }> {
  const rows = await readRows(db);
  const settings = settingsFromRows(rows);
  if (!settings.enabled || !settings.topic) return { sent: null, reason: "disabled" };

  const kind = notificationDue(settings, options.hour, options.today, {
    morning: rows[KEYS.lastMorning] ?? null,
    evening: rows[KEYS.lastEvening] ?? null,
  });
  if (!kind) return { sent: null, reason: "not due" };

  const { claimed, previous } = await claim(db, kind, options.today);
  if (!claimed) return { sent: null, reason: "already sent" };
  // A late evening nudge also stands in for the morning summary it replaced.
  if (kind === "evening") await claim(db, "morning", options.today);

  const digest = await loadDigest(db, options.today, options.careStartDate);
  const notification = buildNotification(kind, digest.today, digest.overdue);
  if (!notification) return { sent: null, reason: "nothing to do" };
  try {
    await publish(settings, notification, options.fetcher);
  } catch (error) {
    // Give the slot back so the next tick retries instead of losing the day.
    await release(db, kind, previous);
    throw error;
  }
  return { sent: kind };
}
