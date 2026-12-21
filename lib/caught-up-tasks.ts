// Overdue work finished today.
//
// The day's list only holds tasks still inside their window, so an overdue task
// left the overdue list when it was completed and appeared nowhere: a keeper
// could clear a dozen and still read "Completed today 0".
//
// "Today" is when the care happened (`occurred_at`) in the household's time
// zone, not when it was logged. Care a keeper backdates to an earlier day is
// not counted here. Tasks still in their window are excluded because the day's
// own list already carries them.
import { CARE_SCHEDULE_JOIN_SQL, TASK_IS_OVERDUE_SQL } from "./care-window.ts";
import { dateInTimeZone, DEFAULT_TIME_ZONE } from "./date.ts";

/** Binds: today, then the bounds from `caughtUpBounds`. */
export const CAUGHT_UP_TASKS_SQL =
  "SELECT t.id, t.schedule_id AS scheduleId, t.animal_id AS animalId, a.name AS animalName, a.species, " +
  "t.task_type AS taskType, t.title, t.details, t.due_date AS dueDate, e.outcome AS outcome, " +
  "COALESCE(s.grace_days, 0) AS graceDays, 1 AS complete, e.id AS completionEventId, " +
  "e.completed_by_member_id AS completedByMemberId, COALESCE(e.completed_by_name, e.actor_role) AS completedBy, " +
  "e.occurred_at AS occurredAt " +
  "FROM care_tasks t JOIN animals a ON a.id=t.animal_id " + CARE_SCHEDULE_JOIN_SQL +
  " JOIN husbandry_events e ON e.task_id=t.id AND e.due_date=t.due_date AND e.voided_at IS NULL " +
  "WHERE a.active = 1 AND a.brumating = 0 AND " + TASK_IS_OVERDUE_SQL +
  " AND e.occurred_at >= ? AND e.occurred_at < ? ORDER BY a.name, t.title, t.due_date";

/** A UTC range wide enough to hold the local day in any zone; narrowed below. */
export function caughtUpBounds(today: string): [string, string] {
  const midnight = Date.parse(`${today}T00:00:00.000Z`);
  return [
    new Date(midnight - 86_400_000).toISOString(),
    new Date(midnight + 2 * 86_400_000).toISOString(),
  ];
}

/** Keeps only the rows whose care happened on the household's current day. */
export function caughtUpOn<T extends { occurredAt: string }>(
  rows: T[],
  today: string,
  timeZone = DEFAULT_TIME_ZONE,
): T[] {
  return rows.filter((row) => dateInTimeZone(timeZone, new Date(row.occurredAt)) === today);
}
