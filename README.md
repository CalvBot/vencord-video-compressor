# VideoCompressor

A Vencord plugin. When a video is too big for Discord, it opens a window where you trim and
compress it to fit, then sends it. `/share <link>` (or `/shareedit <link>` to trim it first) posts the video, GIF or images behind a link as
files.

## Install

1. Install [ffmpeg](https://ffmpeg.org/), for example with `winget install Gyan.FFmpeg`.
2. Get the plugin with the
   [Vencord Plugin Installer](https://github.com/CalvBot/vencord-plugin-installer/releases/latest).

## What it does

- Catches videos over your upload limit, however you add them: drag and drop, paste, the + button
  or a shared Clip.
- Knows your limit from your Nitro tier and the server's boosts.
- Lets you trim the video, pick which audio tracks to keep and set their volume.
- Compresses in the background while you keep using Discord, then uploads the result.
- Uses your NVIDIA card if you have one, otherwise the CPU.

## /share

```
/share https://www.youtube.com/watch?v=dQw4w9WgXcQ
/shareedit https://x.com/i/status/1234567890123456789
```

- Takes links to X, Pinterest, YouTube, TikTok, Instagram, Reddit, Twitch clips, Bluesky and most
  other video sites.
- Posts the files right away (setting: `sendRightAway`). A video over your upload limit opens the
  trim and compress window instead.
- `/shareedit` always opens that window for the video, so you can cut it or change its size first.
- While it downloads, a message only you can see shows a progress bar. It goes away once the video is ready.
- X and Pinterest are fetched directly. Every other site goes through
  [yt-dlp](https://github.com/yt-dlp/yt-dlp): the plugin uses yours if it's installed, or fetches its
  own copy the first time and updates it when a site stops working.
- YouTube also needs [Deno](https://deno.com/) (`winget install DenoLand.Deno`) or Node.js for yt-dlp to
  work reliably.
- When a site refuses (a login-only video, or YouTube's "confirm you're not a bot"), it tries again
  with your browser's cookies: each browser you have, Firefox first (setting: `shareCookies`).
  Chrome's and Edge's cookies often can't be read, so Firefox is the one to stay logged in on.
- Videos come as MP4 at up to 1080p. Anything over 500 MB is refused.
- GIFs from X are posted as GIF files (setting: `realGifs`). If one would be over 10 MB, the MP4 is
  posted instead.
- Posts you can only see when logged in don't work.
