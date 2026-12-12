import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import {
  buildNotification,
  groupDigestLines,
  hourInTimeZone,
  invalidHours,
  normalizeHour,
  normalizeServer,
  notificationDue,
  readNotificationSettings,
  runNotificationTick,
  saveNotificationSettings,
  settingsFromRows,
} from "../lib/care-notifications.ts";

class BoundStatement {
  private readonly statement: StatementSync;
  private readonly values: SQLInputValue[];
  constructor(statement: StatementSync, values: SQLInputValue[] = []) {
    this.statement = statement;
    this.values = values;
  }
  bind(...values: unknown[]) { return new BoundStatement(this.statement, values as SQLInputValue[]); }
  async first<T>() { return (this.statement.get(...this.values) as T | undefined) ?? null; }
  async all<T>() { return { results: this.statement.all(...this.values) as T[] }; }
  async run() {
    const result = this.statement.run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

class SqliteD1 {
  readonly sqlite = new DatabaseSync(":memory:");
  prepare(sql: string) { return new BoundStatement(this.sqlite.prepare(sql)); }
}

function fixture() {
  const adapter = new SqliteD1();
  adapter.sqlite.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE animals (id TEXT PRIMARY KEY, name TEXT, species TEXT, active INTEGER DEFAULT 1, brumating INTEGER DEFAULT 0);
    CREATE TABLE care_schedules (id TEXT PRIMARY KEY, grace_days INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE care_tasks (id TEXT PRIMARY KEY, schedule_id TEXT, animal_id TEXT, task_type TEXT, title TEXT, details TEXT,
      due_date TEXT NOT NULL, missed_at TEXT, skipped_at TEXT);
    CREATE TABLE husbandry_events (id TEXT PRIMARY KEY, task_id TEXT, due_date TEXT, voided_at TEXT, outcome TEXT);
    INSERT INTO animals (id, name, species) VALUES ('a1', 'Achilles', 'Ball Python'), ('a2', 'Ares', 'Ball Python'), ('a3', 'Dracarys', 'Bearded Dragon');
    INSERT INTO animals (id, name, species, active) VALUES ('gone', 'Old', 'Ball Python', 0);
    INSERT INTO care_tasks (id, animal_id, title, due_date) VALUES
      ('feed1', 'a1', 'Feed', '2026-12-07'),
      ('feed2', 'a2', 'Feed', '2026-12-07'),
      ('mist', 'a3', 'Mist', '2026-12-07'),
      ('done', 'a3', 'Salad', '2026-12-07'),
      ('archived', 'gone', 'Feed', '2026-12-07'),
      ('late', 'a3', 'Spot clean', '2026-12-05');
    INSERT INTO husbandry_events (id, task_id, due_date) VALUES ('e1', 'done', '2026-12-07');
  `);
  return { adapter, db: adapter as unknown as D1Database };
}

function recordingFetch(status = 200) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

test("hours and servers are validated", () => {
  assert.equal(normalizeHour(8), 8);
  assert.equal(normalizeHour("19"), 19);
  assert.equal(normalizeHour(24), null);
  assert.equal(normalizeHour(7.5), null);
  assert.equal(normalizeServer("https://ntfy.sh/"), "https://ntfy.sh");
  assert.equal(normalizeServer("http://192.168.1.20:8080"), "http://192.168.1.20:8080");
  assert.equal(normalizeServer("ftp://ntfy.sh"), null);
  assert.equal(normalizeServer("https://user:pw@ntfy.sh"), null);
  assert.equal(invalidHours(8, 7), "The evening reminder has to come after the morning summary.");
  assert.equal(invalidHours(8, null), null);
});

test("defaults: 8 AM summary, 7 PM reminder; an empty evening value means off", () => {
  const defaults = settingsFromRows({});
  assert.equal(defaults.morningHour, 8);
  assert.equal(defaults.eveningHour, 19);
  assert.equal(defaults.enabled, false);
  assert.equal(settingsFromRows({ notify_evening_hour: "" }).eveningHour, null);
});

test("the hour is read in the household's time zone", () => {
  const now = new Date("2026-12-07T13:30:00Z");
  assert.equal(hourInTimeZone("America/New_York", now), 8);
  assert.equal(hourInTimeZone("America/Los_Angeles", now), 5);
});

test("each message goes out once a day, and a late start skips straight to the evening", () => {
  const settings = { morningHour: 8, eveningHour: 19 };
  const none = { morning: null, evening: null };
  assert.equal(notificationDue(settings, 7, "2026-12-07", none), null);
  assert.equal(notificationDue(settings, 8, "2026-12-07", none), "morning");
  assert.equal(notificationDue(settings, 12, "2026-12-07", { morning: "2026-12-07", evening: null }), null);
  assert.equal(notificationDue(settings, 19, "2026-12-07", { morning: "2026-12-07", evening: null }), "evening");
  assert.equal(notificationDue(settings, 21, "2026-12-07", none), "evening");
  assert.equal(notificationDue(settings, 21, "2026-12-07", { morning: null, evening: "2026-12-07" }), null);
  assert.equal(notificationDue({ morningHour: 8, eveningHour: null }, 22, "2026-12-07", none), "morning");
});

test("the same task across animals collapses into one line", () => {
  assert.deepEqual(groupDigestLines([
    { animalName: "Achilles", title: "Feed", dueDate: "2026-12-07" },
    { animalName: "Ares", title: "Feed", dueDate: "2026-12-07" },
    { animalName: "Dracarys", title: "Mist", dueDate: "2026-12-07" },
  ]), ["• Feed: Achilles, Ares", "• Mist: Dracarys"]);
});

test("messages say what is due, what is overdue, and stay quiet in an empty evening", () => {
  const today = [{ animalName: "Achilles", title: "Feed", dueDate: "2026-12-07" }];
  const overdue = [{ animalName: "Dracarys", title: "Spot clean", dueDate: "2026-12-05" }];
  const morning = buildNotification("morning", today, overdue)!;
  assert.equal(morning.title, "1 care task today + 1 overdue");
  assert.match(morning.message, /Feed: Achilles[\s\S]*Overdue \(1\):\n• Spot clean: Dracarys/);
  assert.equal(buildNotification("morning", [], [])!.title, "No care due today");
  assert.equal(buildNotification("evening", [], []), null);
  assert.equal(buildNotification("evening", today, [])!.title, "1 care task still to do");
});

test("a very long list is cut short instead of being rejected by ntfy", () => {
  const many = Array.from({ length: 400 }, (_, index) => ({ animalName: `Animal ${index}`, title: `Task ${index}`, dueDate: "2026-12-07" }));
  const message = buildNotification("morning", many, [])!.message;
  assert.ok(message.length < 3100);
  assert.match(message, /more in Shed$/);
});

test("a topic is created on first read and can be replaced", async () => {
  const { db } = fixture();
  const first = await readNotificationSettings(db);
  assert.match(first.topic, /^shed-[0-9a-f]{20}$/);
  assert.equal((await readNotificationSettings(db)).topic, first.topic);
  const renewed = await saveNotificationSettings(db, { newTopic: true });
  assert.notEqual(renewed.topic, first.topic);
});

test("the tick sends nothing while switched off", async () => {
  const { db } = fixture();
  const { calls, fetcher } = recordingFetch();
  assert.deepEqual(await runNotificationTick(db, { today: "2026-12-07", hour: 9, careStartDate: null, fetcher }), { sent: null, reason: "disabled" });
  assert.equal(calls.length, 0);
});

test("the morning tick sends today's open care once, and the evening tick what is left", async () => {
  const { adapter, db } = fixture();
  await saveNotificationSettings(db, { enabled: true, appUrl: "http://shed.local:3000" });
  const settings = await readNotificationSettings(db);
  const { calls, fetcher } = recordingFetch();

  assert.deepEqual(await runNotificationTick(db, { today: "2026-12-07", hour: 8, careStartDate: null, fetcher }), { sent: "morning" });
  assert.deepEqual(await runNotificationTick(db, { today: "2026-12-07", hour: 9, careStartDate: null, fetcher }), { sent: null, reason: "not due" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ntfy.sh");
  assert.equal(calls[0].body.topic, settings.topic);
  assert.equal(calls[0].body.click, "http://shed.local:3000");
  assert.equal(calls[0].body.title, "3 care tasks today + 1 overdue");
  assert.equal(calls[0].body.message, "• Feed: Achilles, Ares\n• Mist: Dracarys\n\nOverdue (1):\n• Spot clean: Dracarys");

  // Everything gets done before the evening: no nudge.
  adapter.sqlite.exec(`INSERT INTO husbandry_events (id, task_id, due_date) VALUES
    ('e2', 'feed1', '2026-12-07'), ('e3', 'feed2', '2026-12-07'), ('e4', 'mist', '2026-12-07'), ('e5', 'late', '2026-12-05')`);
  assert.deepEqual(await runNotificationTick(db, { today: "2026-12-07", hour: 19, careStartDate: null, fetcher }), { sent: null, reason: "nothing to do" });
  assert.equal(calls.length, 1);
});

test("a failed send is retried on the next tick", async () => {
  const { db } = fixture();
  await saveNotificationSettings(db, { enabled: true });
  const failing = recordingFetch(500);
  await assert.rejects(runNotificationTick(db, { today: "2026-12-07", hour: 8, careStartDate: null, fetcher: failing.fetcher }));
  const working = recordingFetch();
  assert.deepEqual(await runNotificationTick(db, { today: "2026-12-07", hour: 8, careStartDate: null, fetcher: working.fetcher }), { sent: "morning" });
});
