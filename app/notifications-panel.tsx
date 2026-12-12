"use client";

import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

type Settings = {
  enabled: boolean;
  server: string;
  topic: string;
  morningHour: number;
  eveningHour: number | null;
  subscribeUrl: string;
};

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function hourLabel(hour: number) {
  const suffix = hour < 12 ? "AM" : "PM";
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve}:00 ${suffix}`;
}

/** Settings → Phone notifications: morning summary and evening reminder through ntfy. */
export function NotificationsPanel({ toast }: { toast: (message: string) => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [server, setServer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/notifications", { cache: "no-store" })
      .then(async (response) => {
        const payload = (await response.json()) as Settings & { error?: string };
        if (!response.ok) throw new Error(payload.error ?? "Couldn’t load notification settings.");
        if (!cancelled) { setSettings(payload); setServer(payload.server); }
      })
      .catch((loadError) => { if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Couldn’t load notification settings."); });
    return () => { cancelled = true; };
  }, []);

  const save = async (change: Record<string, unknown>, message?: string) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/notifications", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
      });
      const payload = (await response.json()) as Settings & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Couldn’t save.");
      setSettings(payload);
      setServer(payload.server);
      if (message) toast(message);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Couldn’t save.");
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/notifications/test", { method: "POST" });
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "The test didn’t send.");
      toast("Test sent. Check your phone.");
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "The test didn’t send.");
    } finally {
      setBusy(false);
    }
  };

  if (!settings) return error ? <p className="form-error" role="alert">{error}</p> : <p>Loading…</p>;

  return (
    <div className="notify-panel">
      <label className="notify-toggle">
        <input type="checkbox" checked={settings.enabled} disabled={busy}
          onChange={(event) => void save({ enabled: event.target.checked }, event.target.checked ? "Phone notifications on." : "Phone notifications off.")} />
        <span><b>Send care notifications</b><small>A summary of today’s care each morning, and a reminder in the evening if anything is still undone.</small></span>
      </label>

      <div className="notify-subscribe">
        <QRCodeSVG value={settings.subscribeUrl} size={132} level="M" marginSize={2} />
        <ol>
          <li>Install the free <b>ntfy</b> app on each keeper’s phone (<a href="https://apps.apple.com/app/ntfy/id1625396347" target="_blank" rel="noreferrer">iPhone</a>, <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy" target="_blank" rel="noreferrer">Android</a>).</li>
          <li>Scan this code, or subscribe to <code>{settings.topic}</code>{settings.server !== "https://ntfy.sh" && <> on <code>{settings.server}</code></>}.</li>
          <li>Tap <b>Send a test</b> below to check it arrives.</li>
        </ol>
      </div>

      <div className="notify-times">
        <label className="field"><span>Morning summary</span>
          <select value={settings.morningHour} disabled={busy} onChange={(event) => void save({ morningHour: Number(event.target.value) })}>
            {HOURS.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </select>
        </label>
        <label className="field"><span>Evening reminder</span>
          <select value={settings.eveningHour ?? ""} disabled={busy} onChange={(event) => void save({ eveningHour: event.target.value === "" ? null : Number(event.target.value) })}>
            <option value="">Off</option>
            {HOURS.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </select>
        </label>
      </div>

      <details className="notify-advanced">
        <summary>Advanced</summary>
        <p>Messages go through ntfy.sh unless you run your own ntfy server. Anyone who knows the topic name can read them, so keep it private. A new topic stops every subscribed phone until it scans the new code.</p>
        <form className="notify-server" onSubmit={(event) => { event.preventDefault(); void save({ server }, "Server saved."); }}>
          <label className="field"><span>ntfy server</span><input value={server} onChange={(event) => setServer(event.target.value)} placeholder="https://ntfy.sh" /></label>
          <button disabled={busy || server === settings.server}>Save server</button>
        </form>
        <button type="button" disabled={busy} onClick={() => {
          if (window.confirm("Make a new private topic? Every phone will need to scan the new code.")) void save({ newTopic: true }, "New topic created.");
        }}>New private topic</button>
      </details>

      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="export-actions"><button type="button" disabled={busy} onClick={() => void sendTest()}>Send a test</button></div>
    </div>
  );
}
