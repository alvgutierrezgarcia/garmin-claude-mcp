import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

const BASE = "https://intervals.icu/api/v1";

// ---------- helpers ----------

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

const isoDaysFromNow = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

function fmtDuration(secs: number | null | undefined) {
  if (secs == null || !isFinite(secs)) return null;
  const s = Math.round(secs);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

/** seconds per km -> "m:ss" */
function fmtPace(secPerKm: number | null | undefined) {
  if (secPerKm == null || !isFinite(secPerKm) || secPerKm <= 0) return null;
  return fmtDuration(secPerKm);
}

const round = (x: number | null | undefined, d = 1) =>
  x == null || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d;

/** Compact view of an activity, enough for a training log. */
function summarizeActivity(a: any) {
  const pace = a.moving_time && a.distance ? (a.moving_time / a.distance) * 1000 : null;
  return {
    id: a.id,
    date: a.start_date_local,
    type: a.type,
    name: a.name,
    description: a.description ?? null,
    distance_km: round(a.distance / 1000, 2),
    moving_time: fmtDuration(a.moving_time),
    elapsed_time: fmtDuration(a.elapsed_time),
    pace_moving: fmtPace(pace),
    gap: a.gap ? fmtPace(1000 / a.gap) : null,
    avg_hr: a.average_heartrate ?? null,
    max_hr: a.max_heartrate ?? null,
    cadence_spm: a.average_cadence ? Math.round(a.average_cadence * 2) : null,
    stride_m: round(a.average_stride, 2),
    elevation_gain_m: a.total_elevation_gain ?? null,
    avg_temp_c: round(a.average_temp, 1),
    training_load: a.icu_training_load ?? null,
    trimp: round(a.trimp, 0),
    intensity_pct: round(a.icu_intensity, 0),
    hr_zones_bpm: a.icu_hr_zones ?? null,
    hr_zone_times_s: a.icu_hr_zone_times ?? null,
    interval_summary: a.interval_summary ?? null,
    laps: a.icu_lap_count ?? null,
    pauses_at_s: a.recording_stops ?? null,
    rpe: a.icu_rpe ?? null,
    feel: a.feel ?? null,
    device: a.device_name ?? null,
    source: a.source ?? null,
  };
}

type Streams = Record<string, number[]>;

/** Pre-processed stream arrays: distance (m), elapsed (s), cumulative moving time (s). */
function prepare(st: Streams, pauseGapSecs = 30, minSpeed = 0.5) {
  const t = st.time ?? [];
  const n = t.length;
  const d: number[] = new Array(n);
  const m: number[] = new Array(n);
  let lastD = 0;
  for (let i = 0; i < n; i++) {
    const di = st.distance?.[i];
    lastD = di == null || !isFinite(di) ? lastD : Math.max(lastD, di);
    d[i] = lastD;
    if (i === 0) {
      m[i] = 0;
      continue;
    }
    const dt = t[i] - t[i - 1];
    const dd = d[i] - d[i - 1];
    const moving = dt > 0 && dt <= pauseGapSecs && dd / dt >= minSpeed;
    m[i] = m[i - 1] + (moving ? dt : 0);
  }
  return { t, d, m, n };
}

function interpAt(d: number[], arr: number[], target: number) {
  let lo = 0;
  let hi = d.length - 1;
  if (target <= d[0]) return arr[0];
  if (target >= d[hi]) return arr[hi];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (d[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  const j = lo;
  const i = j - 1;
  const span = d[j] - d[i] || 1;
  return arr[i] + ((target - d[i]) / span) * (arr[j] - arr[i]);
}

function segmentStats(st: Streams, p: ReturnType<typeof prepare>, start: number, end: number) {
  const { t, d, m, n } = p;
  const elapsed = interpAt(d, t, end) - interpAt(d, t, start);
  const moving = interpAt(d, m, end) - interpAt(d, m, start);
  const dist = end - start;
  let hrSum = 0, hrW = 0, hrMax = 0, cadSum = 0, cadW = 0, gain = 0, loss = 0;
  // Elevation with hysteresis: only count a change once it exceeds ELEV_THRESHOLD,
  // so altimeter noise does not add up to phantom climbing.
  const ELEV_THRESHOLD = 2;
  let ref: number | null = null;
  for (let k = 1; k < n; k++) {
    if (d[k] <= start || d[k - 1] >= end) continue;
    const w = m[k] - m[k - 1];
    const hr = st.heartrate?.[k];
    if (hr != null && hr > 0) {
      if (w > 0) { hrSum += hr * w; hrW += w; }
      hrMax = Math.max(hrMax, hr);
    }
    const cad = st.cadence?.[k];
    if (cad != null && cad > 0 && w > 0) { cadSum += cad * w; cadW += w; }
    const a1 = st.altitude?.[k];
    if (a1 != null && isFinite(a1)) {
      if (ref == null) ref = st.altitude?.[k - 1] ?? a1;
      const da = a1 - (ref as number);
      if (da >= ELEV_THRESHOLD) { gain += da; ref = a1; }
      else if (da <= -ELEV_THRESHOLD) { loss -= da; ref = a1; }
    }
  }
  return {
    from_km: round(start / 1000, 3),
    to_km: round(end / 1000, 3),
    distance_m: Math.round(dist),
    moving_time: fmtDuration(moving),
    elapsed_time: fmtDuration(elapsed),
    stopped_s: Math.round(elapsed - moving),
    pace: fmtPace(moving > 0 ? (moving / dist) * 1000 : null),
    avg_hr: hrW ? Math.round(hrSum / hrW) : null,
    max_hr: hrMax || null,
    cadence_spm: cadW ? Math.round((cadSum / cadW) * 2) : null,
    gain_m: Math.round(gain),
    loss_m: Math.round(loss),
  };
}

/** Fastest moving time over a given distance anywhere in the activity. */
function bestEffort(p: ReturnType<typeof prepare>, target: number) {
  const { d, m, n } = p;
  if (!n || d[n - 1] < target) return null;
  let best = Infinity;
  let bestStart = 0;
  let j = 0;
  for (let i = 0; i < n; i++) {
    const goal = d[i] + target;
    if (goal > d[n - 1]) break;
    if (j < i) j = i;
    while (j < n && d[j] < goal) j++;
    if (j >= n) break;
    const span = d[j] - d[j - 1] || 1;
    const mAtGoal = m[j - 1] + ((goal - d[j - 1]) / span) * (m[j] - m[j - 1]);
    const time = mAtGoal - m[i];
    if (time > 0 && time < best) { best = time; bestStart = d[i]; }
  }
  if (!isFinite(best)) return null;
  return {
    distance_m: target,
    time: fmtDuration(best),
    pace: fmtPace((best / target) * 1000),
    from_km: round(bestStart / 1000, 2),
  };
}

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  private async streams(activityId: string, types: string[]): Promise<Streams> {
    const data = await this.icu(`/activity/${activityId}/streams.json?types=${types.join(",")}`);
    const out: Streams = {};
    for (const s of Array.isArray(data) ? data : []) out[s.type] = s.data;
    return out;
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;
    const SPLIT_TYPES = ["time", "distance", "heartrate", "cadence", "altitude", "velocity_smooth"];

    this.server.tool(
      "getRecentActivities",
      {
        days: z.number().optional().describe("Days back, default 14 (ignored if oldest is given)"),
        oldest: z.string().optional().describe("YYYY-MM-DD, start of range"),
        newest: z.string().optional().describe("YYYY-MM-DD, end of range (default today)"),
        full: z.boolean().optional().describe("Return the raw intervals.icu objects instead of a compact summary"),
      },
      async ({ days = 14, oldest, newest, full = false }) => {
        const from = oldest ?? isoDaysFromNow(-days);
        const to = newest ? `&newest=${newest}` : "";
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${from}${to}`);
        return json(full ? data : (data as any[]).map(summarizeActivity));
      },
    );

    this.server.tool(
      "getActivity",
      {
        activityId: z.string().describe("Activity id, e.g. i216482685"),
      },
      async ({ activityId }) => {
        const data = await this.icu(`/activity/${activityId}?intervals=true`);
        delete data.skyline_chart_bytes;
        return json({ summary: summarizeActivity(data), raw: data });
      },
    );

    this.server.tool(
      "getActivitySplits",
      {
        activityId: z.string().describe("Activity id, e.g. i216482685"),
        splitMeters: z.number().optional().describe("Split length in metres, default 1000"),
      },
      async ({ activityId, splitMeters = 1000 }) => {
        const st = await this.streams(activityId, SPLIT_TYPES);
        const p = prepare(st);
        if (!p.n) return json({ error: "No streams for this activity" });
        const total = p.d[p.n - 1];
        const splits = [];
        for (let s = 0; s < total - 1; s += splitMeters) {
          splits.push({ split: splits.length + 1, ...segmentStats(st, p, s, Math.min(s + splitMeters, total)) });
        }
        return json({ total: segmentStats(st, p, 0, total), splits });
      },
    );

    this.server.tool(
      "getActivitySegment",
      {
        activityId: z.string().describe("Activity id, e.g. i216482685"),
        fromKm: z.number().describe("Start of the segment in km, e.g. 6"),
        toKm: z.number().describe("End of the segment in km, e.g. 16"),
      },
      async ({ activityId, fromKm, toKm }) => {
        const st = await this.streams(activityId, SPLIT_TYPES);
        const p = prepare(st);
        if (!p.n) return json({ error: "No streams for this activity" });
        const end = Math.min(toKm * 1000, p.d[p.n - 1]);
        return json(segmentStats(st, p, fromKm * 1000, end));
      },
    );

    this.server.tool(
      "getBestEfforts",
      {
        activityId: z.string().describe("Activity id, e.g. i216482685"),
        distances: z.array(z.number()).optional().describe("Distances in metres, default 400, 1000, 1609, 3000, 5000, 10000, 15000, 21097.5"),
      },
      async ({ activityId, distances = [400, 1000, 1609, 3000, 5000, 10000, 15000, 21097.5] }) => {
        const st = await this.streams(activityId, ["time", "distance", "velocity_smooth"]);
        const p = prepare(st);
        return json(distances.map((x) => bestEffort(p, x)).filter(Boolean));
      },
    );

    this.server.tool(
      "getActivityStreams",
      {
        activityId: z.string().describe("Activity id, e.g. i216482685"),
        types: z.array(z.string()).optional().describe("Stream types, default time, distance, heartrate, cadence, altitude, velocity_smooth"),
        everySeconds: z.number().optional().describe("Resample to one point every N seconds, default 10"),
      },
      async ({ activityId, types = SPLIT_TYPES, everySeconds = 10 }) => {
        const wanted = Array.from(new Set(["time", ...types]));
        const st = await this.streams(activityId, wanted);
        const t = st.time ?? [];
        const keep: number[] = [];
        let next = 0;
        for (let i = 0; i < t.length; i++) {
          if (t[i] >= next || i === t.length - 1) { keep.push(i); next = t[i] + everySeconds; }
        }
        const out: Record<string, unknown[]> = {};
        for (const [k, arr] of Object.entries(st)) out[k] = keep.map((i) => arr?.[i] ?? null);
        return json({ points: keep.length, everySeconds, streams: out });
      },
    );

    this.server.tool(
      "updateActivity",
      {
        activityId: z.string().describe("Activity id, e.g. i216482685"),
        name: z.string().optional(),
        description: z.string().optional().describe("Notes for the activity"),
        rpe: z.number().min(1).max(10).optional().describe("Perceived exertion 1-10"),
        feel: z.number().min(1).max(5).optional().describe("intervals.icu feel: 1 strong ... 5 weak"),
      },
      async ({ activityId, name, description, rpe, feel }) => {
        const body: Record<string, unknown> = {};
        if (name) body.name = name;
        if (description != null) body.description = description;
        if (rpe != null) body.icu_rpe = rpe;
        if (feel != null) body.feel = feel;
        const data = await this.icu(`/activity/${activityId}`, { method: "PUT", body: JSON.stringify(body) });
        return json(summarizeActivity(data));
      },
    );

    this.server.tool(
      "getWellness",
      {
        days: z.number().optional().describe("Days back, default 7 (ignored if oldest is given)"),
        oldest: z.string().optional().describe("YYYY-MM-DD"),
        newest: z.string().optional().describe("YYYY-MM-DD"),
      },
      async ({ days = 7, oldest, newest }) => {
        const from = oldest ?? isoDaysFromNow(-days);
        const to = newest ? `&newest=${newest}` : "";
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${from}${to}`);
        return json(data);
      },
    );

    this.server.tool(
      "getAthlete",
      {},
      async () => json(await this.icu(`/athlete/${athlete}`)),
    );

    this.server.tool(
      "listEvents",
      {
        oldest: z.string().describe("YYYY-MM-DD"),
        newest: z.string().describe("YYYY-MM-DD"),
      },
      async ({ oldest, newest }) => json(await this.icu(`/athlete/${athlete}/events?oldest=${oldest}&newest=${newest}`)),
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );
  }
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
