import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CAUGHT_UP_TASKS_SQL, caughtUpBounds, caughtUpOn } from "../lib/caught-up-tasks.ts";

test("overdue work counts as completed today by when the care happened", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE animals (id TEXT PRIMARY KEY, name TEXT, species TEXT, active INTEGER, brumating INTEGER);
    CREATE TABLE care_schedules (id TEXT PRIMARY KEY, grace_days INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE care_tasks (id TEXT PRIMARY KEY, schedule_id TEXT, animal_id TEXT, task_type TEXT, title TEXT, details TEXT, due_date TEXT);
    CREATE TABLE husbandry_events (id TEXT PRIMARY KEY, task_id TEXT, due_date TEXT, outcome TEXT, occurred_at TEXT, actor_role TEXT, completed_by_member_id TEXT, completed_by_name TEXT, voided_at TEXT);
    INSERT INTO animals VALUES ('a', 'Animal', 'Species', 1, 0), ('gone', 'Gone', 'Species', 0, 0);
    INSERT INTO care_schedules VALUES ('chore', 2);
  `);
  const add = (id: string, due: string, occurredAt: string | null, opts: { schedule?: string; animal?: string; voided?: string } = {}) => {
    db.prepare("INSERT INTO care_tasks VALUES (?, ?, ?, 'general', ?, '', ?)").run(id, opts.schedule ?? null, opts.animal ?? "a", id, due);
    if (occurredAt) db.prepare("INSERT INTO husbandry_events VALUES (?, ?, ?, 'done', ?, 'Zookeeper', NULL, NULL, ?)").run(`e-${id}`, id, due, occurredAt, opts.voided ?? null);
  };
  add("late", "2026-08-12", "2026-08-13T18:00:00.000Z");
  add("late-evening", "2026-08-12", "2026-08-14T02:00:00.000Z"); // 10 PM on the 13th in New York
  add("past-window", "2026-08-10", "2026-08-13T18:00:00.000Z", { schedule: "chore" });
  add("in-window", "2026-08-12", "2026-08-13T18:00:00.000Z", { schedule: "chore" }); // on the day's own list
  add("due-today", "2026-08-13", "2026-08-13T18:00:00.000Z"); // on the day's own list
  add("last-night", "2026-08-12", "2026-08-13T02:00:00.000Z"); // 10 PM on the 12th in New York
  add("backdated", "2026-08-12", "2026-08-12T12:00:00.000Z");
  add("voided", "2026-08-12", "2026-08-13T18:00:00.000Z", { voided: "2026-08-13T19:00:00.000Z" });
  add("open", "2026-08-12", null);
  add("archived", "2026-08-12", "2026-08-13T18:00:00.000Z", { animal: "gone" });

  const today = "2026-08-13";
  const rows = db.prepare(CAUGHT_UP_TASKS_SQL).all(today, ...caughtUpBounds(today)) as Array<{ id: string; occurredAt: string }>;
  assert.deepEqual(
    caughtUpOn(rows, today, "America/New_York").map((row) => row.id).sort(),
    ["late", "late-evening", "past-window"],
  );
});
