# Don't Roast Me 完整部署指南

本文档说明如何从零部署 **Don't Roast Me** 的全套服务（网页端 + v6 防作弊排行榜服务端 + Android 客户端编译）。

---

## 1. 环境要求

- **服务器**：Linux（1C1G / 2C2G 即可，内存占用 < 50MB）
- **Node.js**：`>= 18.0`（服务端零第三方 npm 依赖，无需 `npm install`）
- **Nginx**：用于托管网页静态资源与反代 `/flappy-api/`
- **进程守护**：PM2 或 systemd（二选一）

---

## 2. 如果部署到你自己的域名（必改的 2 处配置）

默认代码指向演示站 `https://wobok.tech`。部署到你自己的域名时，只需修改以下两处：

1. **修改排行榜接口地址 `API_BASE`**
   - 打开 `web/play.html` 与 `app/src/main/assets/index.html`
   - 搜索 `https://wobok.tech/flappy-api`，替换为你的域名接口，例如 `https://your-domain.com/flappy-api`
2. **修改 Nginx 配置中的域名与路径**
   - 检查 `deploy/nginx-dont-roast-me.conf`（默认静态目录 `/var/www/dont-roast-me/`）
   - 检查 `deploy/nginx-flappy-api.conf`（默认反代本机 `127.0.0.1:3050`）
   - 如需提供 APK 下载，将签名后的 `DontRoastMe-V1.0.0.apk` 放入服务器 `/var/www/dont-roast-me/downloads/` 目录

---

## 3. 部署排行榜服务端（v6 分段发管防作弊版）

将仓库中的 `server/` 目录上传至服务器 `/opt/flappy-leaderboard`：

```bash
mkdir -p /opt/flappy-leaderboard
cp -r server/* /opt/flappy-leaderboard/
cd /opt/flappy-leaderboard
```

### 方式 A：使用 PM2 启动（推荐）

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

### 方式 B：使用 systemd 启动

```bash
sudo cp flappy-leaderboard.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now flappy-leaderboard
```

### 验证服务端运行状态

```bash
curl http://127.0.0.1:3050/health
```

正常返回包含 `"version":"v6-chunked-verified"` 即启动成功。首次运行会自动在 `data/` 下生成持久化签名密钥 `token_secret.key` 与榜单数据文件，**切勿删除 `data/` 目录**。

---

## 4. 部署网页端与 Nginx 反代

1. 将仓库中的 `web/` 目录内容复制到服务器静态目录：

```bash
sudo mkdir -p /var/www/dont-roast-me
sudo cp -r web/* /var/www/dont-roast-me/
```

2. 将 `deploy/nginx-dont-roast-me.conf` 与 `deploy/nginx-flappy-api.conf` 中的 `location` 块加入你站点的 HTTPS `server { ... }` 配置中。
3. 检查并重载 Nginx：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

4. 浏览器访问 `https://your-domain.com/dont-roast-me/` 即可开始游玩。

---

## 5. 排行榜本地管理命令（`admin.js`）

服务端支持**自动热重载**，在 `/opt/flappy-leaderboard` 目录下执行以下任意命令均实时生效，无需重启 Node 进程：

```bash
node admin.js list                  # 查看当前周榜前 20 名（含设备 ID）
node admin.js remove <昵称或设备ID>  # 删除指定异常成绩并刷新排名
node admin.js ban <昵称或设备ID>     # 拉黑作弊设备并删除其成绩（后续提交静默丢弃）
node admin.js unban <设备ID>         # 解除设备拉黑
node admin.js banned                 # 查看已拉黑设备列表
```

---

## 6. Android APK 编译与签名

- **方式 A（GitHub Actions 自动编译）**：将本仓库推送至 GitHub 后，`.github/workflows/build-apk.yml` 会自动使用 JDK 17 + Gradle 8.7 编译出 Debug APK，可在 Actions 页面直接下载。
- **方式 B（本地 Android Studio 编译）**：直接用 Android Studio 打开仓库根目录即可编译；发布 Release 包时请在 Android Studio 中选择 `Build -> Generate Signed Bundle / APK`，使用你自己生成的 `.jks` 签名密钥（**切勿将 `.jks` 文件提交至公开仓库**）。
