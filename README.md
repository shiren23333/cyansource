<div align="center">

<img src="site/sourceicon.jpg" width="120" alt="青源 CyanSource 图标" />

# 青源 CyanSource · 资源分发管理系统

**iOS 应用资源分发源站 —— 一份数据，喂饱所有签名工具。**

[中文](README.md) | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/Platform-iOS-lightgrey.svg)
![Deploy](https://img.shields.io/badge/Deploy-Cloudflare%20Workers-orange.svg)
![Status](https://img.shields.io/badge/Status-Release-brightgreen.svg)
![Version](https://img.shields.io/badge/Version-1.2-blue.svg)
![Tests](https://img.shields.io/badge/Tests-167%20passing-brightgreen.svg)

</div>

青源（CyanSource）是一个 iOS 应用资源分发源站，基于 Cloudflare Worker + D1 构建，面向 iOS 系统的签名工具客户端：带手机可用的中英文双语管理后台（支持 PWA 添加到主屏幕，全屏打开），
同一份应用数据输出双端兼容合并格式，一个源地址全能签、轻松签、eSign、
AltStore、SideStore、Feather 都能直接订阅。空站部署，不含任何第三方应用数据，
应用在后台自己添加或导入。

> **一个网页浏览器就能完成全部操作**：部署后打开后台地址即可管理应用、导入同步、检测清理、改设置，手机浏览器也行，还可添加到主屏幕像 App 一样全屏打开，无需安装任何客户端。

## 界面预览

| 登录 | 概览 |
| --- | --- |
| ![登录](docs/preview/01-login-dark.png) | ![概览](docs/preview/02-overview-dark.png) |

| 应用列表（深色） | 应用列表（浅色） |
| --- | --- |
| ![应用列表深色](docs/preview/03-apps-dark.png) | ![应用列表浅色](docs/preview/04-apps-light.png) |

## 目录

- [界面预览](#界面预览)
- [功能特性](#功能特性)
- [快速开始](#快速开始)
- [使用方法](#使用方法)
- [配置说明](#配置说明)
- [项目结构](#项目结构)
- [常见问题](#常见问题)
- [参与贡献](#参与贡献)
- [许可证](#许可证)

## 功能特性

### 双端兼容，一个地址

- `/source.json` —— 双端兼容合并格式（推荐）：顶层与每条应用同时含 eSign 字段与 AltStore 字段，全能签、轻松签、eSign、AltStore、SideStore、Feather 订阅同一个地址即可
- `/altstore.json` —— 同一份合并格式，旧地址兼容保留，已订阅的不用换
- 两端共用私密密钥、UDID 拉黑与拉取缓存，数据库不可用时返回兜底副本仍可拉源；源输出按版本日期新到旧，置顶应用排最前
- 源图标可在后台自定义（客户端显示的源头像）：基本设置里选择本地图片上传（自动裁方形压缩存本站）或填源图标链接，留空用默认图标，与项目图标分开

### 应用管理

- 搜索、分类筛选（游戏 / 社交 / 影音 / 办公 / 其他，关键词自动分类、可手动改）
- 置顶精选、批量设分类、批量删除、重复应用一键清理（保留最高版本）
- 导入前预览：先看将新增 / 跳过 / 预计写入行数，确认后才写库

### 导入与同步

- 粘贴 JSON、源地址抓取、本地文件 / 文件夹批量上传（`.json` / `.txt` / `.ipa`）
- 兼容主流源格式：纯数组、`{apps}`、`{data}`、AltStore `versions[]`、字段别名自动映射
- GitHub 仓库地址直抓（找源文件，没有则抓 Releases 的 `.ipa`，同名只保留最高版本）
- 最多 50 个源定时自动同步：单源失败不影响其他、低版本不降级、失效源标红提示

### 文件托管

- IPA 上传到 **GitHub Releases**或 **Cloudflare R2**，直链自动登记进源
- 同名新版本自动更新条目不重复，旧版本保留可回滚
- 超过 95MB 的大文件自动分片上传（上限 2GB），下载时本站拼接并支持断点续传

### 源维护自动化

- 直链 / 图标失效检测：后台并行全量扫描（几分钟扫完）、每日自动扫描、防误杀判定
- 失效应用一键下架 + 黑名单（同步不再加回）、同步确认仍失效自动删除
- 长期未更新应用自动隐藏（可调月数，数据保留、更新后自动恢复）

### 安全与备份

- 源私密密钥、UDID 监控自动拉黑、登录防爆破、操作日志
- 一键备份导出，可配置每日自动备份到 GitHub 私有仓库
- 概览页显示今日用量估算（D1 / Workers / Queues）

## 快速开始

### 前置条件

- 一个 Cloudflare 账号
- 本地安装 [Wrangler](https://developers.cloudflare.com/workers/wrangler/)

### 部署

```bash
npm i -g wrangler
wrangler login
wrangler d1 create my-source-db        # 把输出的 database_id 填进 wrangler.toml
wrangler d1 execute my-source-db --remote --file=d1_seed.sql
wrangler queues create my-source-link-scan
wrangler deploy
```

部署后打开 `https://<你的域名>/admin`，首次打开设置管理员密码（无默认密码），
然后在后台改源名称与公告、添加或导入自己的应用。

## 使用方法

| 地址 | 用途 |
|---|---|
| `/admin` | 管理后台（手机可用） |
| `/source.json` | 双端兼容订阅地址（推荐，eSign 类与 AltStore 类通用） |
| `/altstore.json` | 同一份双端兼容数据（旧地址兼容保留） |

开启源私密后，订阅地址需带密钥，后台「源设置 → 客户端源地址」可一键复制完整地址。

日常维护基本全自动：定时同步更新应用、每日扫描检测失效、失效自动清理。
你只需要偶尔打开后台看看概览和操作日志。

## 配置说明

主要配置都在后台完成，无需改代码：

| 配置 | 位置 | 说明 |
|---|---|---|
| 源名称 / 公告 / 副标题 / 主题色 | 源设置 → 基本设置 | 公告支持 `{udid}` `{appsCount}` 等占位符 |
| 源私密密钥 | 源设置 → 源私密化 | 开启后无密钥拉源返回 403 |
| 自动同步 | 源设置 → 定时自动同步 | 最多 50 个源，频率 2–72 小时 |
| GitHub 抓取 Token | 源设置 → 定时自动同步 | 只读公开仓库，解决仓库抓取限流 |
| GitHub 文件托管 | 源设置 → GitHub 文件托管 | 公开仓库 + Contents 读写 Token |
| 自动备份 | 源设置 → 自动备份 | 私有仓库 + 专用 Token，每日备份 |
| 隐藏长期未更新 | 源设置 | 默认 6 个月，可关、可调 1–36 个月 |
| 每日自动扫描 | 应用 → 直链检测 | 默认凌晨 3 点，可关、可改整点 |

Token 均只保存在数据库中、后台永不回显、备份导出不包含。不要把 Token 发到聊天或公开仓库里。

## 项目结构

### 架构示意

```mermaid
flowchart LR
    subgraph Clients["签名工具客户端"]
        A["全能签 / 轻松签 / eSign"]
        B["AltStore / SideStore / Feather"]
    end
    subgraph CF["Cloudflare"]
        W["Worker<br/>后台 + 双端兼容源输出"]
        DB[("D1 数据库<br/>应用 / 设置 / 日志")]
        Q["Queues<br/>直链并行扫描"]
        C["Cache<br/>源拉取缓存 + 兜底副本"]
        W <--> DB
        W --> Q
        W <--> C
    end
    subgraph GH["GitHub（可选）"]
        R["Releases 文件托管"]
        BK["私有仓库自动备份"]
    end
    S["外部应用源<br/>自动同步抓取"]
    Admin["站长手机<br/>管理后台"]
    A -->|"/source.json"| W
    B -->|"/altstore.json"| W
    Admin -->|"/admin"| W
    S -->|"定时同步"| W
    W -->|"上传 IPA"| R
    W -->|"每日备份"| BK
```


```
wrangler.toml      部署配置（填 database_id）
src/index.js       路由 + 定时任务 + 队列消费者
src/admin.js       后台接口 /api/*
src/sync.js        源拉取 / 导入 / 同步
src/source.js      双端兼容源输出 + UDID 监控 + 缓存
src/linkcheck.js   直链 / 图标失效检测
src/github.js      GitHub Releases 文件托管
src/normalize.js   主流源格式兼容
site/              管理后台页面 + 源图标
test/              单元测试
d1_seed.sql        数据库初始化
```

## 常见问题

**部署需要哪些 Cloudflare 资源？**

一个 Worker、一个 D1 数据库和一个 Queues 队列，按快速开始的命令创建即可。

**原源挂了，我的源受影响吗？**

应用列表和下载直链已复制存入自己数据库，原源挂了不影响拉取与下载；
只有直链本身失效时才下不了，失效检测 + 黑名单会自动清理这类条目。

**文件放 GitHub 公开仓库安全吗？**

直链任何人拿到都能下载，只放自己的公开应用，私密包不要放。

**本地怎么测试？**

```bash
node --test test/*.test.mjs
wrangler dev --local
```

## 参与贡献

欢迎提 [Issue](../../issues) 和 [Pull Request](../../pulls)。

1. [Fork 本仓库](../../fork)，从 `main` 切出功能分支
2. 改动前先跑一遍单元测试：`node --test test/*.test.mjs`
3. 新增功能请补对应测试，修复问题请说明复现方式
4. [提交 Pull Request](../../compare) 时写清改动内容和原因

涉及源格式兼容的改动，请附上脱敏后的源 JSON 样例，方便复现。

## 许可证

[MIT](LICENSE) © ren

## 免责声明

- 本项目仅供学习与技术研究使用，使用者应遵守所在国家和地区的法律法规。
- 本项目为空站程序，不内置、不提供任何第三方应用数据；站内应用内容由部署者自行添加、导入或同步，其来源与合法性由部署者自行负责。
- 使用者应确保自己有权分发站内应用，不得利用本项目传播盗版、破解、侵权或其他违法内容；因使用本项目产生的任何法律责任，由使用者自行承担，与项目作者无关。
- 本项目按「现状」提供，不对可用性、数据完整性作任何明示或默示担保；部署者应自行做好备份，数据丢失风险自担。
- 若权利人认为站内内容侵犯其权益，请联系部署者处理；项目作者不对部署者的运营行为负责。
- UDID 风控说明：源拉取时，签名工具可能在请求中携带设备 UDID；本项目会记录 UDID、IP 与拉取时间用于异常监控与拉黑判定，数据仅存于部署者自己的数据库，不上传第三方。部署者公开运营时，应向使用者说明该记录行为，并依法处理相关数据。
