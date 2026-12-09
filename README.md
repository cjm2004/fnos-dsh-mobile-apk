# DSH 安卓会话控制（dsh-mobile）

> 在 Android 手机上查看、回复、管理你的 DSH（DeepSeekRuntime）会话。

DSH 是跑在飞牛 NAS 上的 AI 编程助手。这个项目让你**离开电脑也能跟进任务**：手机上看会话进度、读思考过程、回复指令、查看产出文件、收完成通知，并在有新版本时应用内更新。

## 组成

| 部分 | 说明 |
|---|---|
| **APK**（`apk/`） | WebView 外壳 + 本地前端，安装即用 |
| **桥接服务 bridge**（`src/bridge/server.mjs`） | 零依赖 Node 服务，部署在 NAS 上，把 DSH 客户端协议收敛成 REST + SSE |
| **fnOS FPK**（`server-fpk/`） | 把桥接服务打包成飞牛应用，应用中心一键装、常驻自启 |
| **Android 源码**（`src/android/`） | Java + `assets/www` 前端，无 Gradle，`build.sh` 直接出包 |

## 功能

- 会话列表 / 详情 / 实时事件流（SSE），分页与增量加载
- 回复、停止、新建会话、重命名
- 思考过程展示；模型与推理强度切换
- 附件：图片内联、文件上传；产出文件预览与下载
- 用量与缓存命中率显示
- 分组排序（最新优先 / 父子分组）、置顶、隐藏
- 深色 / 浅色 / 跟随系统；自定义主题色（持久化）
- 前台服务通知：会话结束提醒、可长按回复
- **APK 应用内更新**（`GET /m/version` 检查、`GET /m/apk` 下载并校验）
- 访问权限三档：仅查看 / 文件夹内修改 / 全部权限
- 用户提问（user-questions）与审批（approvals）通道

## 快速开始

### 1. 部署桥接服务（NAS 侧）

**方式 A：fnOS 应用（推荐）**

```bash
# 在工程目录构建 FPK（需要 fnpack）
cd server-fpk && fnpack build --directory .
# 产物 dshmobile-<version>.fpk 传到 NAS，应用中心「手动安装」
```

**方式 B：直接跑 Node（任意 Linux）**

```bash
cp src/bridge/config.example.json src/bridge/config.json   # 然后改 token / 路径
node src/bridge/server.mjs
```

### 2. 配置

`config.json` 关键项：

```json
{
  "port": 18765,
  "host": "::",
  "token": "<32 位十六进制，首次启动会自动生成并写回>",
  "dshUrl": "http://127.0.0.1:13080",
  "launchTokenLog": "/vol1/@appdata/Harness/harness.log",
  "attachmentsDir": "/vol1/@appshare/Harness/.dsh/attachments/v1"
}
```

- `token`：手机访问桥接服务的凭证（`X-Auth` 头或 `?t=`）。**不要提交到仓库。**
- `launchTokenLog`：DSH 的启动日志路径，桥接服务从中读取 launch token 换取会话 cookie。
- 有公网 IPv6 / DDNS 时 `host` 保持 `::`（双栈），否则手机连不上。

### 3. 安装 APK

从 [Releases](../../releases) 下载最新 `dsh-mobile-<version>.apk` 安装；首次打开填写：

1. NAS 地址（如 `http://192.168.2.240:18765` 或你的域名）
2. 上面配置里的 `token`

## 构建 APK

```bash
cd src/android
bash build.sh    # 需要 aapt2 / d8 / apksigner（Android SDK build-tools）
```

签名证书请自备（`keystore/` 已在 `.gitignore` 中排除）：

```bash
keytool -genkeypair -keystore keystore/dshmobile.jks -alias dshmobile \
  -keyalg RSA -keysize 2048 -validity 36500 -storepass <你的密码>
```

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/m/sessions` | 会话列表（分页、置顶/隐藏） |
| GET | `/m/session/<id>` | 会话详情（精简+增量） |
| GET | `/m/stream?session=` | SSE 事件流 |
| POST | `/m/session/<id>/prompt` | 发送消息（含附件） |
| POST | `/m/session/<id>/cancel` | 停止当前回合 |
| POST | `/m/session` | 新建会话 |
| GET | `/m/version` | 版本信息（应用内更新用） |
| GET | `/m/apk` | 下载最新 APK |
| GET | `/m/blob`、`/m/file` | 附件 / 产出文件 |

所有接口都需要 `X-Auth: <token>`（或 `?t=<token>`）。

## 目录结构

```text
apk/          已构建安装包
src/android/  Android 工程（Java + assets/www）
src/bridge/   桥接服务（server.mjs）
server-fpk/   fnOS FPK 工程
docs/         设计与接口文档
tools/        构建/冒烟脚本
```

## 说明

- 桥接服务使用 DSH 自身的客户端协议，**不修改 DSH 本体**；DSH 升级若协议变动需要同步适配。
- App 是 WebView 外壳，界面改动只需替换 `assets/www`，不用重编 Java。
- 本项目与 DeepSeek/飞牛官方无隶属关系。

## License

MIT

