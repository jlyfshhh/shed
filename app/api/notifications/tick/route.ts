import { ensureDatabase } from "@/db/runtime";
import { internalErrorResponse } from "@/lib/api-errors";
import { getCareStartDate } from "@/lib/care-settings";
import { hourInTimeZone, runNotificationTick } from "@/lib/care-notifications";
import { dateInTimeZone } from "@/lib/date";
import { binding, sharedSecretIsAuthorized, shedTimeZone } from "@/lib/env";

export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };

/**
 * Called every few minutes by the container's own scheduler loop (see
 * docker-entrypoint.sh) with a token generated fresh at each start. Nothing
 * outside the container knows the token, so this route cannot be used to spam
 * the household's phones.
 */
export async function POST(request: Request) {
  const token = binding("SHED_NOTIFY_TOKEN");
  if (!token) return Response.json({ error: "Notifications are not scheduled on this install" }, { status: 503, headers: noStore });
  if (!(await sharedSecretIsAuthorized(request, token, "X-Shed-Notify-Token"))) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: noStore });
  }
  try {
    const timeZone = shedTimeZone();
    const today = dateInTimeZone(timeZone);
    const db = await ensureDatabase(today);
    const result = await runNotificationTick(db, {
      today,
      hour: hourInTimeZone(timeZone),
      careStartDate: await getCareStartDate(db),
    });
    return Response.json(result, { headers: noStore });
  } catch (error) {
    return internalErrorResponse(error, { context: "Notification tick failed", message: "Unable to send notifications", headers: noStore });
  }
}
