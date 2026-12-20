# Talo

Real-time chat for Android, iOS and the web, built from a single Expo (React Native) codebase with Supabase as the backend.

**[Live demo](https://tl-chatting.vercel.app)** · [Tiếng Việt](README.vi.md)

Talo is a personal project. It covers the parts of a messenger that are hard to get right: live sync, calls, push notifications and privacy rules enforced in the database.

## Features

- **Messaging:** one-to-one and group chat, replies, mentions, reactions, polls, image albums
- **Message control:** edit, recall, 8-second undo send, pin, save, scheduled sending
- **Live status:** typing indicators, online presence, read receipts, unread counts
- **Calls:** one-to-one voice and video over WebRTC, with a TURN relay fallback
- **Push notifications:** Android through Expo, and web push in the browser
- **Search:** messages, images, files and links across all rooms
- **Privacy:** blocking, reporting, visibility settings, and a PIN or biometric app lock on mobile
- **Interface:** English and Vietnamese, light and dark themes

## Tech stack

| Layer | Technology |
|---|---|
| App | Expo SDK 56, React Native 0.85, TypeScript (strict) |
| Navigation | Expo Router |
| State | Zustand |
| Styling | NativeWind (Tailwind CSS) |
| Backend | Supabase: PostgreSQL, Auth, Realtime, Storage, Edge Functions |
| Calls | WebRTC, Cloudflare TURN |
| Hosting | Vercel (web), EAS Build (Android) |

## How it works

```
Screen → Hook → Store / Service → Supabase
```

- **Access rules live in PostgreSQL.** Clients only hold the public key. Row Level Security decides what each user can read or write.
- **Calls are peer to peer.** Supabase Realtime carries only the signalling. Audio and video go directly between devices, or through TURN when a direct connection fails.
- **Scheduled messages run on the server.** A `pg_cron` job delivers them, so the sender's device can be offline.
- **Reconnects fetch only what changed.** Incremental sync avoids reloading the whole conversation.

## Getting started

You need Node.js 18 or later and a free [Supabase](https://supabase.com) project.

```bash
git clone https://github.com/bolobala247-dev/TL-chatting.git
cd TL-chatting
npm install
```

Create `.env.local` in the project root:

```bash
EXPO_PUBLIC_SUPABASE_URL=your-project-url
EXPO_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
```

Apply the database migrations to your own Supabase project:

```bash
npx supabase login
npx supabase link --project-ref your-project-ref
npx supabase db push
```

Start the app:

```bash
npx expo start
```

Press `w` for web, `a` for Android or `i` for iOS. Calls on mobile use native modules, so they need a development build (`npm run android` or `npm run ios`) instead of Expo Go.

Push notifications and the TURN relay need extra keys. See [web push setup](supabase/WEB_PUSH_SETUP.md) and [Android push setup](supabase/ANDROID_PUSH_SETUP.txt) (in Vietnamese).

## Project structure

```
app/                  Screens and layouts (Expo Router)
src/components/       UI components
src/hooks/            Realtime, messages, presence, calls
src/services/         All Supabase access
src/stores/           Zustand stores
supabase/migrations/  SQL schema, RLS policies and functions
supabase/functions/   Edge Functions for push and TURN credentials
```

## Status

Working demo, under active development. An offline message queue and on-device search are in the codebase behind feature flags and are turned off by default. Automated tests and crash reporting are still to come.

## License

[MIT](LICENSE)
