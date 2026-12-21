# tether

Play one YouTube track on every phone and laptop in the room, in sync.

Static page. No server, no accounts, no API keys, no tracking.

## How it works

- The page is plain HTML/CSS/JS on GitHub Pages.
- Rooms are peer-to-peer WebRTC connections opened with [Trystero](https://github.com/dmotz/trystero) (MIT).
  Trystero uses public relays only to introduce peers; playback state travels
  directly between the browsers, end to end encrypted.
- Playback is the YouTube IFrame player. One device is the host and is the clock.
  It broadcasts its position once a second; every other device measures the drift
  against that position and seeks when it slips past 200 ms.
- Each device has its own offset slider, for speakers that output late
  (Bluetooth in particular). Positive means "play this device further ahead".

## Use

1. Open the page on every device.
2. On one device: **Start a room**. A six-character code appears.
3. On the others: type the code (or open the invite link) and tap **Join**.
4. On the host, either search YouTube Music from the search box and tap a
   result, or paste a link. `youtube.com`, `youtu.be` and `music.youtube.com`
   links all work: the video id is read from the URL and played in the same
   player. Play, pause and seek from the host.
5. If one speaker sounds behind, raise its offset slider until it locks in.

## Limits

- Public YouTube videos only. Age-restricted, rented or private videos will not play.
- Search has no API key. It reads Piped, an open YouTube front end that returns
  JSON with CORS open, and tries a short list of instances. If they are all down
  the page says so and you can still paste a link. A video whose owner disabled
  embedding cannot play here; the page says "that one cannot play here".
- Phones and laptops must be online; WebRTC needs a path between them. Same WiFi is
  the reliable case. A strict corporate or carrier NAT can block the direct link.
- YouTube ads play per device, so ad breaks can pull one device out of sync until
  the next correction.
- iOS needs one tap before audio starts; the page shows a tap prompt when the
  browser blocks autoplay.

MIT licensed. Not affiliated with YouTube.
