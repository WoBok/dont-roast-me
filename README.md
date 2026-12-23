# Don't Roast Me

> **Fly or fry — keep flapping, or become dinner.**

**简体中文** · [English](./README.en.md)

一款 32-bit 复古火山像素风街机游戏，提供 **网页端（适配微信与移动端全屏）**、**Android 客户端** 与 **排行榜服务端**。

**在线试玩**：[https://wobok.tech/dont-roast-me/](https://wobok.tech/dont-roast-me/)

## 仓库目录结构

```text
dont-roast-me/
├── README.md                        # 项目说明与快速上手
├── LICENSE                          # MIT 开源协议
├── .gitignore                       # 忽略密钥、运行数据与编译产物
├── .github/workflows/build-apk.yml  # GitHub Actions 自动编译 Debug APK
├── web/                             # 网页端（静态部署即可运行）
│   ├── index.html                   # 官网落地页（全屏入口 + 下载引导）
│   ├── play.html                    # 游戏主程序
│   ├── assets/                      # 背景与小鸟精灵图
│   ├── downloads/                   # 放置发布的 APK 文件
│   └── nginx-dont-roast-me.conf     # 网页端 Nginx 配置片段
├── server/                          # 排行榜服务端（Node.js >= 18，零依赖）
│   ├── package.json
│   ├── server.js                    # v6 分段发管与回放校验服务
│   ├── admin.js                     # 本地榜单管理命令行工具
│   ├── bird-contours.json           # 小鸟轮廓碰撞数据
│   ├── ecosystem.config.cjs         # PM2 启动配置
│   ├── flappy-leaderboard.service   # systemd 服务配置
│   └── nginx-flappy-api.conf        # API 反代 Nginx 配置片段
├── deploy/                          # 完整生产部署文档与 Nginx 模板
│   ├── DEPLOY.md
│   ├── nginx-dont-roast-me.conf
│   └── nginx-flappy-api.conf
├── app/                             # Android WebView 源码（minSdk 24 / targetSdk 34）
├── build.gradle                     # Android 顶层构建配置
├── settings.gradle
└── gradle.properties
```

## 本地快速运行

1. **启动排行榜服务端**（需要 Node.js >= 18）：
   ```bash
   cd server
   node server.js
   ```
   默认监听 `http://127.0.0.1:3050`，访问 `http://127.0.0.1:3050/health` 返回 `ok: true` 即启动成功。

2. **启动网页端本地预览**：
   ```bash
   cd web
   python3 -m http.server 8080
   ```
   浏览器打开 `http://127.0.0.1:8080/` 即可游玩（如需连接本地服务端，将 `web/play.html` 中的 `API_BASE` 临时改为 `http://127.0.0.1:3050`）。

## 生产环境部署

详细的服务器部署（PM2 / systemd）、Nginx 静态托管与 `/flappy-api/` 反代、自建域名替换步骤，以及 `admin.js` 榜单管理命令，请查看完整文档：**[`deploy/DEPLOY.md`](./deploy/DEPLOY.md)**。

## Android 客户端编译

- 推送代码到 GitHub 后，Actions 会自动触发编译并生成 Debug APK（位于 Actions 产物 `DontRoastMe-Debug-APK`）。
- 本地可使用 Android Studio 直接打开仓库根目录进行调试或使用自有 `.jks` 密钥签名打包 Release APK。

## License

[MIT](./LICENSE)
