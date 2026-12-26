# Pura

![checks](https://github.com/enkidaa/pura-wellness/actions/workflows/checks.yml/badge.svg)

A wellness app (Flutter + Supabase) with a daily suggestion written by a language model, and a safety layer that decides what you are allowed to read.

Personal project, rewritten from scratch after a no-code prototype. Built with Claude as a coding copilot; product and architecture decisions are mine. Tested in daily use on iOS only. The interface is in Italian, English and French; AI suggestions are currently in Italian.

## What it does

- Daily routine made of practices and supplements you choose, with scheduling and local reminders
- Sleep log (manual or from Apple Health), fasting tracker, menstrual cycle, weekly plant diversity
- Skincare photos and health documents in private storage
- A catalogue of practices with an explicit evidence level (most are honestly marked "not verified")
- "Focus of the day": one suggestion based on your recent data
- Biological age estimate (PhenoAge) from an uploaded blood panel

## How the AI part works

1. **The app never calls the model.** It calls a Supabase Edge Function with the user's token, so Row Level Security also applies inside the function. The API key exists only as a server secret.
2. **A digest, not raw history.** Events are aggregated before they are sent. Free-text notes and the latest uploaded document are sent as written; see [PRIVACY_ARCHITECTURE.md](PRIVACY_ARCHITECTURE.md).
3. **Structured output.** A JSON schema is requested and every field is validated; anything malformed is an error.
4. **A second opinion.** The model's own safety label is not trusted. A separate call and a keyword rule re-check every text field, and the strictest verdict wins ([`safety.ts`](supabase/functions/focus-del-giorno/safety.ts), [tests](supabase/functions/focus-del-giorno/safety_test.ts)): diagnosis or treatment is withheld, ungrounded medical claims are replaced, warning signs add a pointer to a professional.
5. **Numbers are computed, not generated.** The model only transcribes biomarkers; the age formula is plain code.
6. **Metadata-only logs** (model, latency, tokens, category) and a limit of 10 requests per user per day.

## Benchmark

`benchmark/` compares safety classification across Gemini and Mistral models on synthetic cases. The harness is ready; no results are published yet.

## Known gaps

- No in-app account deletion or data export
- Automated tests cover the safety decision rules, not the model calls themselves
- Android, web and desktop folders are Flutter scaffolding, not tested

## Run it

1. Install [Flutter](https://docs.flutter.dev/get-started/install) and create a [Supabase](https://supabase.com) project
2. Copy `lib/services/supabase_config.example.dart` to `lib/services/supabase_config.dart` and fill in your URL and public key
3. `supabase link --project-ref <your-ref>` then `supabase db push`
4. Deploy the function: see `supabase/functions/focus-del-giorno/DEPLOY.md`
5. `flutter pub get && flutter run`

## Licence

MIT. Fonts: Fraunces and Inter, SIL Open Font License (`assets/fonts/`).
