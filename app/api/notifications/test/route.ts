import { ensureDatabase } from "@/db/runtime";
import { getCareStartDate } from "@/lib/care-settings";
import { buildNotification, loadDigest, publish, readNotificationSettings } from "@/lib/care-notifications";
import { dateInTimeZone } from "@/lib/date";
import { requireCapability } from "@/lib/household-auth";
import { shedTimeZone } from "@/lib/env";

export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };

/** Send this morning's summary right now, so a keeper can check their phone is subscribed. */
export async function POST(request: Request) {
  const today = dateInTimeZone(shedTimeZone());
  const db = await ensureDatabase(today);
  const auth = await requireCapability(request, db, "household.manage");
  if (auth.response) return auth.response;
  const settings = await readNotificationSettings(db);
  const digest = await loadDigest(db, today, await getCareStartDate(db));
  const notification = buildNotification("morning", digest.today, digest.overdue)!;
  try {
    await publish(settings, { ...notification, title: `Test: ${notification.title}` });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "no answer";
    return Response.json({ error: `Could not reach the ntfy server (${detail}).` }, { status: 502, headers: noStore });
  }
  return Response.json({ sent: true }, { headers: noStore });
}
