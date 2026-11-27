# Stagehand — 2–3 minute demo script

**Pitch (10 s):** "When a teacher is presenting a live online workshop, Stagehand lets them catch 'can't hear you' ×3
or a shared deploy error — and see how much time the current section has left — in one glance at their G2
glasses, acknowledge it with a tap, and keep teaching with the phone in their pocket."

## Setup (before the demo, ~5 min)

1. Server: `npm run build && npm run start -w apps/server` (or `npm run dev:server`), then `npm run bootstrap` and
   sign in on the dashboard (http://localhost:8787).
2. Dashboard → **Demo** → **Create demo workshop** (accelerated agenda: 6 min, three 2-minute sections with cues) —
   or create a real one: "Deploy your first API", 30 min, sections *Intro & setup* (5 min, cue "Share the repo
   link"), *Deploy to cloud* (15 min, cue "Show the logs tab"), *Q&A* (10 min).
3. Glasses: pair the plugin (Pairing → Even Hub phone plugin → code) on the phone in the Even app, **or** run the
   official simulator:
   `node node_modules/@evenrealities/evenhub-simulator/bin/index.js "http://localhost:5173/?server=http://localhost:8787&pair=<CODE>"`
   (with `npm run dev:hub` running).
4. Chat source — choose one and **say which one you use**:
   - *Live:* a Meet or Zoom Web App test meeting in Chrome/Edge with the extension paired and capture started
     (chat panel open), plus a second device to type as "students".
   - *Labelled replay:* the Demo tab buttons. Everything replayed is badged **REPLAY** / `[replay]` and traverses
     the real ingestion → classification → live stream → SDK path. Never present it as a live meeting.
5. Keep the dashboard visible on a laptop for the audience, the glasses view (simulator window or phone mirror) next
   to it.

## Script

| Time | Action | Show / say |
| --- | --- | --- |
| 0:00 | Status bar: Chat capture · Backend · AI · Plugin · Glasses | "Each link is checked separately — a socket alone doesn't prove the glasses rendered; 'Glasses: Rendering' only appears after the plugin reports an SDK render." |
| 0:15 | Glasses home → tap **Start workshop** (or Start on the phone) | Glasses: `LIVE · 30 min left`, `1/3 Intro & setup`, `Section 4:59 left`, `Cue: Share the repo link`. "Time is derived from server timestamps, so refreshes and reconnects never reset it." |
| 0:30 | Students type `no sound`, `can't hear you`, `audio gone` (or Demo → **Audio complaints**) | Within a second the glasses switch to `Audio issue · 3 people` / "3 participants report no sound." with two quotes. "It reports what chat says — it doesn't guess my mic is muted. Three different phrasings, one alert, counted by distinct people; one person repeating themselves wouldn't count twice." |
| 0:50 | Tap **Acknowledge** on the glasses | Glasses return home; dashboard shows the alert acknowledged instantly. "Acknowledged issues don't immediately come back; new complaints after a cooldown would raise a recurrence." |
| 1:05 | Students: `deploy fails with 403 forbidden`, `I get a 403 error when I run the deploy command`, `stuck on the deploy step, 403 here too` (or Demo → **Deployment blocker**) | Glasses: `BLOCKER: … · 3 people`. "Different wording, same step — grouped. An unrelated npm error stays separate. With an API key Claude groups these; without one you see 'Rules (AI fallback)' — never a silent fake." |
| 1:25 | Scroll to **Save question**, tap | Glasses: "Done: Question saved"; home shows `Questions (1)`. Phone/dashboard → Questions: the saved item with its original evidence; Mark answered / Defer / Reopen. "Nothing is marked answered automatically." |
| 1:45 | Phone: **Next** section | Glasses: `2/3 Deploy to cloud`, `Section 14:59 left`, `Cue: Show the logs tab`. Optionally **+5 min section**: "Extending a section never silently extends the workshop — that's a separate button." |
| 2:05 | Demo → **Disconnection** (or toggle Wi-Fi on the phone) | All live connections drop; a screen-share complaint arrives while disconnected. The plugin reconnects, gets the authoritative snapshot and shows `Screen share issue`. "If the phone or server blinks, nothing is lost — state lives on the server." |
| 2:25 | Double-tap on the alert → home; double-tap on home | Home, then the **system** exit dialog (Even OS behaviour preserved). |
| 2:35 | Close: Data tab | "Chat retention is bounded, the teacher can delete a session's chat, and the AI disclosure is right there. Students just use their normal meeting chat — no app, no sign-up." |

## Backup lines

- Countdown overtime: create the demo workshop (2-minute sections) and wait — the glasses show `Section OVER by 0:12`
  and a one-time milestone line; warnings never repeat.
- Recovery: Demo → **Recovery** — "I can hear you now" / "audio is fine" are counted as "N now say it works", never as
  new failures.
- AI outage: Demo → **AI outage** — status flips to "Rules only (simulated AI outage)" and grouping continues.
