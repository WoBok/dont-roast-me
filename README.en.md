# Don't Roast Me

> **Fly or fry — keep flapping, or become dinner.**

[简体中文](./README.md) · **English**

A 32-bit retro volcano pixel-art arcade game, available as a **web version (fullscreen-ready for WeChat and mobile)**, an **Android client**, and a **leaderboard server**.

**Play online**: [https://wobok.tech/dont-roast-me/](https://wobok.tech/dont-roast-me/)

## Repository Structure

```text
dont-roast-me/
├── README.md                        # Project overview and quick start (Chinese)
├── README.en.md                     # Project overview and quick start (English)
├── LICENSE                          # MIT License
├── .gitignore                       # Ignores secrets, runtime data and build artifacts
├── .github/workflows/build-apk.yml  # GitHub Actions: build Debug APK
├── web/                             # Web client (static hosting is enough)
│   ├── index.html                   # Landing page (fullscreen entry + download guide)
│   ├── play.html                    # Main game
│   ├── assets/                      # Background and bird sprites
│   ├── downloads/                   # Published APK files
│   └── nginx-dont-roast-me.conf     # Nginx snippet for the web client
├── server/                          # Leaderboard server (Node.js >= 18, zero dependencies)
│   ├── package.json
│   ├── server.js                    # v6 chunked pipe & replay verification service
│   ├── admin.js                     # Local leaderboard admin CLI
│   ├── bird-contours.json           # Bird contour collision data
│   ├── ecosystem.config.cjs         # PM2 config
│   ├── flappy-leaderboard.service   # systemd service config
│   └── nginx-flappy-api.conf        # Nginx snippet for API reverse proxy
├── deploy/                          # Production deployment docs and Nginx templates
│   ├── DEPLOY.md
│   ├── nginx-dont-roast-me.conf
│   └── nginx-flappy-api.conf
├── app/                             # Android WebView source (minSdk 24 / targetSdk 34)
├── build.gradle                     # Android top-level build config
├── settings.gradle
└── gradle.properties
```

## Run Locally

1. **Start the leaderboard server** (requires Node.js >= 18):
   ```bash
   cd server
   node server.js
   ```
   It listens on `http://127.0.0.1:3050` by default. `GET http://127.0.0.1:3050/health` returning `ok: true` means it is up.

2. **Start the web client preview**:
   ```bash
   cd web
   python3 -m http.server 8080
   ```
   Open `http://127.0.0.1:8080/` in a browser to play. To connect to the local server, temporarily set `API_BASE` in `web/play.html` to `http://127.0.0.1:3050`.

## Production Deployment

For server deployment (PM2 / systemd), Nginx static hosting and `/flappy-api/` reverse proxy, custom domain setup, and `admin.js` leaderboard commands, see the full guide: **[`deploy/DEPLOY.md`](./deploy/DEPLOY.md)**.

## Build the Android Client

- Pushing code to GitHub triggers Actions to build a Debug APK automatically (artifact `DontRoastMe-Debug-APK`).
- Locally, open the repository root in Android Studio for debugging, or sign and package a Release APK with your own `.jks` key.

## License

[MIT](./LICENSE)
