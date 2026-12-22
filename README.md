# Threshold by Deorhi

The member site for Threshold, a dawn practice for people aged 50 to 75. Members sign in with their phone number, get 14 free days, see upcoming sessions with countdowns, and enter each session in Airmeet through their own link. This version is built for the demo on 23 December 2026: text messages and payments are simulated, everything else is real.

## What is where

| Part | Where it runs | Files |
| --- | --- | --- |
| Member site | GitHub Pages (static, no build) | `index.html`, `config.js`, `assets/` |
| Team view | GitHub Pages, at `/admin` | `admin.html` |
| Backend | Supabase Edge Function `api`, project `threshold` (Mumbai) | `supabase/functions/api/` |
| Database | Supabase Postgres, same project | `supabase/migrations/` |

`config.js` holds the backend's address. Nothing secret is in this repository: the team view's key and the Airmeet links live only in the database.

## How a member gets into a session

1. They sign in with a six-digit code sent to their phone. In demo mode the code is shown on screen instead.
2. The backend works out what they may enter: the 14-day trial, one free Sunday Circle, membership, and anything bought separately (the Gita course, the journey).
3. When they press Enter, the backend checks again, gives them their own Airmeet attendee link (the first time, it takes the next free one from a pool made in advance), records attendance for the streak, and the site opens Airmeet in a new tab.
4. Signing in on a second device signs the first one out.

Airmeet trusts its links, not our sign-in, so the per-member link is what keeps a shared link traceable to one person. Each night the backend pauses the links of anyone whose trial or membership has run out. Without an Airmeet API key this is recorded in our database only; with one, the same step would block the attendee in Airmeet.

## Deploying

**Site:** GitHub Pages, set in Settings > Pages to deploy from the `main` branch, folder `/ (root)`. The address is https://harshbhatt-toi.github.io/threshold/. Every push to `main` redeploys. `.nojekyll` tells Pages to serve the files as they are. On a free GitHub plan, Pages needs this repository to be public.

**Backend:** with the Supabase CLI, `supabase functions deploy api --project-ref ypqaqnnsztmzuyfaihov --no-verify-jwt`. The function uses the project's own URL and service key, which Supabase provides; members authenticate with the backend's own session tokens instead of Supabase JWTs.

**Fresh database:** run the migration, then fill in and run `supabase/seed.example.sql`.

## The team view

Open `/admin` on the site and enter the admin key. From there you can change any member's situation (trial day, paid, free Sunday used, Gita bought, paused, streak), add demo sessions, run the nightly check, and reset the demo data. Changes reach the member's page within a minute, or at once when they switch back to its tab.

## Tests

The timetable, access, streak and nudge rules are in `supabase/functions/api/logic.ts`:

```
npx tsx --test tests/logic.test.ts
```

## Not real yet

- Text messages: needs an SMS or WhatsApp provider; `/otp/start` returns the code while `demo_mode` is on.
- Payments: `/pay` records a payment straight away. A live site sends the member to a payment gateway (Razorpay, for example) and applies the payment from its webhook.
- Airmeet: links come from a pool of attendees made by hand in the trial account, so Airmeet shows members as "Demo Member 01" and so on. With the API, each member would get an attendee in their own name.
- Session topics, speakers and prices are samples.
