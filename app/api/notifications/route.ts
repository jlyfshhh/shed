import { ensureDatabase } from "@/db/runtime";
import { internalErrorResponse } from "@/lib/api-errors";
import {
  invalidHours,
  normalizeHour,
  normalizeServer,
  readNotificationSettings,
  saveNotificationSettings,
  subscribeUrl,
  type NotificationSettings,
} from "@/lib/care-notifications";
import { requireCapability } from "@/lib/household-auth";
import { readJsonObject } from "@/lib/json-body";

export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };

function view(settings: NotificationSettings) {
  return { ...settings, subscribeUrl: subscribeUrl(settings) };
}

export async function GET(request: Request) {
  try {
    const db = await ensureDatabase();
    const auth = await requireCapability(request, db, "household.manage");
    if (auth.response) return auth.response;
    return Response.json(view(await readNotificationSettings(db)), { headers: noStore });
  } catch (error) {
    return internalErrorResponse(error, { context: "Notification settings failed", message: "Unable to load notification settings", headers: noStore });
  }
}

export async function POST(request: Request) {
  try {
    const db = await ensureDatabase();
    const auth = await requireCapability(request, db, "household.manage");
    if (auth.response) return auth.response;
    const parsed = await readJsonObject(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;

    const current = await readNotificationSettings(db);
    const update: Parameters<typeof saveNotificationSettings>[1] = {};
    if ("enabled" in body) update.enabled = body.enabled === true;
    if ("server" in body) {
      const server = normalizeServer(body.server);
      if (!server) return Response.json({ error: "The ntfy server needs to be an http:// or https:// address." }, { status: 400, headers: noStore });
      update.server = server;
    }
    if ("morningHour" in body) {
      const hour = normalizeHour(body.morningHour);
      if (hour === null) return Response.json({ error: "Pick a morning hour between 0 and 23." }, { status: 400, headers: noStore });
      update.morningHour = hour;
    }
    if ("eveningHour" in body) {
      const off = body.eveningHour === null || body.eveningHour === "";
      const hour = off ? null : normalizeHour(body.eveningHour);
      if (!off && hour === null) return Response.json({ error: "Pick an evening hour between 0 and 23, or turn the reminder off." }, { status: 400, headers: noStore });
      update.eveningHour = hour;
    }
    const problem = invalidHours(update.morningHour ?? current.morningHour, update.eveningHour !== undefined ? update.eveningHour : current.eveningHour);
    if (problem) return Response.json({ error: problem }, { status: 400, headers: noStore });
    if (body.newTopic === true) update.newTopic = true;
    // Tapping a notification should open Shed the way this household reaches it.
    update.appUrl = normalizeServer(new URL(request.url).origin) ?? undefined;

    return Response.json(view(await saveNotificationSettings(db, update)), { headers: noStore });
  } catch (error) {
    return internalErrorResponse(error, { context: "Notification settings failed", message: "Unable to save notification settings", headers: noStore });
  }
}
