# Stagehand — live run-through (2–3 minutes)

There is no demo or replay mode. Everything below uses a real Google Meet or Zoom Web App meeting, captured by the
browser extension.

**Pitch (10 s):** "When a teacher is presenting a live online workshop, Stagehand lets them catch 'can't hear you' ×3
or a shared deploy error — and see how much time the current section has left — in one glance at their G2
glasses, acknowledge it with a tap, and keep teaching with the phone in their pocket."

## Setup (~10 min)

1. Server: `npm run build && npm run start -w apps/server`, then open the app (http://localhost:8787, or your HTTPS address)
   and sign in: **Continue with Google**, or the setup code that `npm run bootstrap` prints.
2. Create the workshop, e.g. "Deploy your first API", 30 min, sections *Intro & setup* (5 min, cue "Share the repo
   link"), *Deploy to cloud* (15 min, cue "Show the logs tab"), *Q&A* (10 min).
3. Glasses: open Stagehand in the Even app on the phone and sign in there too (Google, or a code from Settings →
   Devices → Add another device), **or** run the
   official simulator:
   `node node_modules/@evenrealities/evenhub-simulator/bin/index.js "http://localhost:5173/?server=http://localhost:8787&pair=<CODE>"`
   (with `npm run dev:hub` running).
4. Chat: load the extension, pair it (Settings → Devices → Pair the browser extension), host a Meet (or join a Zoom meeting via "Join
   from your browser"), open the chat panel, choose the meeting tab in the popup and press **Start**. Have one or
   more helpers join from other devices to type as students.
5. Keep the app open in a laptop browser and the glasses view (simulator window or phone mirror) next to it.

## Script

| Time | Action | Show / say |
| --- | --- | --- |
| 0:00 | Status line, opened: Chat capture · Backend · AI · Phone · Glasses | "Each link is checked separately — a socket alone doesn't prove the glasses rendered." |
| 0:15 | Tap **Start workshop** on the glasses (or Start on the phone) | Glasses: `LIVE · 30 min left`, `1/3 Intro & setup`, `Section 4:59 left`, `Cue: Share the repo link`. |
| 0:30 | Helpers type `no sound`, `can't hear you`, `audio gone` | Glasses: `Audio issue · 3 people` / "3 participants report no sound." "It reports what chat says — it doesn't guess my mic is muted." |
| 0:50 | Tap **Acknowledge** | Glasses return home; the app shows the alert acknowledged. |
| 1:05 | Helpers: `deploy fails with 403 forbidden`, `I get a 403 error when I run the deploy command`, `stuck on the deploy step, 403 here too` | Glasses: `BLOCKER: … · 3 people`. With an API key Claude groups these; without one the footer says "Rules (AI fallback)". |
| 1:25 | Scroll to **Save question**, tap | Glasses: "Done: Question saved"; the app → Questions shows it with its original messages. |
| 1:45 | Phone: **Next** section | Glasses: `2/3 Deploy to cloud`, `Cue: Show the logs tab`. |
| 2:05 | Toggle Wi-Fi on the phone, have a helper type `your screen share froze`, `screen is frozen` | The app reconnects, gets the server's snapshot and shows `Screen share issue`. |
| 2:25 | Double-tap on the alert → home; double-tap on home | Home, then the system exit dialog. |
