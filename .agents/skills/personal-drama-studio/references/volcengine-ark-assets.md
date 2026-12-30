# 拓途短剧工作台 · 火山方舟私域素材库与字节资产管理手册（`pds cast-assets ark-*`）

> 适用场景：将工作台人物资产库（`cast_assets`）、原创短剧角色/造型卡或复刻工作室造型照上传至字节火山方舟（Volcengine Ark）私域素材库、关联本地人物、同步审核状态（`Processing → Active / Failed`）、删除字节云端资产释放额度与删旧重传。

---

## 一、核心铁律、自动化授权边界与风控

1. **自动化任务操作权限铁律（上传免确认，删除必确认）**：
   - ✅ **允许外部 Agent 自主执行（无需提前询问用户确认）**：
     - 查询配置与列表（`ark-config`、`ark-list`）、同步云端状态（`ark-sync`、`ark-status`）；
     - **上传未入库人物至字节私域素材库并等待审核变为 `Active`**（`pds cast-assets ark-upload <castAssetId> --wait --json`，含对本地尚无有效云端绑定或历史已 `Failed` 资产的上传）；
     - 将云端已有字节资产关联到本地人物（`ark-bind <arkAssetId> --cast-asset <id>`）。
   - 🛑 **严禁私自执行，必须先征得用户明确确认**：
     - **删除字节云端素材（`pds cast-assets ark-delete <arkAssetId>`）**（不可逆且可能影响其他剧集正在使用的 `asset://`）；
     - **会删除已有 `Active` / `Processing` 云端资产的删旧重传（`ark-upload <id> --replace`）** 与删除云端素材组；
     - **遇到额度满（`QuotaExceeded` / `LimitExceeded`）时**：严禁外部 Agent 自行挑选并删除旧资产腾额度，必须先用 `ark-list` 展示当前云端占用列表，**等用户明确指定要删除哪几个字节素材后再执行 `ark-delete`**。

2. **严格 `Active` 门禁（必须先同步状态再使用）**：
   - 调用 `CreateAsset` 上传后，初始状态为 **`Processing`**，此时 `is_usable: false`、`asset_uri: null`。
   - **仅当状态变为 `Active` 后**，该素材才具备可用 `asset://<ark_asset_id>` 引用；工作台后端在提交 Seedance 任务时会自动把命中的 `Active` 本地角色图替换为 `asset://<id>`，对 `Processing` / `Failed` / `Deleted` 资产绝不输出 `asset://`。
3. **额度管控：防重复占额 + 删云释额 + 删旧重传**：
   - 火山方舟私域素材库按权益包设容量上限（如免费 Entry 版 50 个素材/50 个素材组，标准版 100 万），虚拟人像库与真人人像库共享额度。
   - 同一本地人物已有 `Active` / `Processing` 绑定时，直接 `ark-upload` 会被后端拒绝，防止误耗额度；需要替换已有云端资产时，须先取得用户确认再用 `--replace`（先 `DeleteAsset` 释放旧额度，再 `CreateAsset` 上传新图）。
   - 额度紧张时经用户确认可执行 `ark-delete <arkAssetId>` 删除字节云端暂不使用的资产以立即释放额度；**该操作绝不删除本地人物资产库（`cast_assets`）数据**，日后随时可重新上传。
4. **跨目录 SHA-256 自动共享**：
   - 工作台同时按 `cast_asset_id`、本地路径与文件内容 **SHA-256** 匹配字节资产。只要某张角色/造型定妆照已上传字节并变为 `Active`，其在独立资产库（`static/cast-assets/`）、原创短剧角色/造型卡（`static/images/`）、复刻工作室换装照（`static/remake/.../looks/`）中的副本均可自动命中同一个 `asset://<id>`。
5. **Seedance 隐私风控与模型边界**：
   - 写实人脸**参考图**（`InputImageSensitiveContentDetected.PrivacyInformation`）：提前上传字节素材库并同步至 `Active` 即可通过；注意 `asset://` 严格按火山方舟账号隔离（火山官方直连或同火山账号的中转站可识别，跨账号中转无法识别）。
   - 含真人实拍人脸的**参考视频**（`InputVideoSensitiveContentDetected.PrivacyInformation`）：Seedance 2.x 仍会拦截含真人实拍人脸的 `reference_video`（如国内真人实拍短剧翻拍）。真人实拍短剧视频编辑复刻应使用 `happywan` / `happywan-prime`，或改走不传原片视频的纯分镜参考模式（`reference`）；3D/漫剧原片视频则可直接走 Seedance 2.5/2.6 视频编辑（工作台自动下发 `ratio: "adaptive"` 与 `duration: -1`）。
6. **公网 URL 前置条件**：
   - 火山方舟 `CreateAsset` 仅接受公网 `http(s)` URL（不支持 Base64）。工作台会自动复用已启用的「设置 → 存储位置 → 参考媒体云存储临时中转（S3/R2/OSS/COS）」或 `PUBLIC_BASE_URL` 签发临时公网链。

---

## 二、标准 CLI 命令速查（`pds cast-assets ark-*`）

```bash
# 1. 查看火山方舟素材库配置（密钥已脱敏）与云端额度占用统计
pds cast-assets ark-config --json

# 2. 查看本地镜像的字节云端资产列表与关联人物状态
pds cast-assets ark-list [--include-deleted] --json

# 3. 从字节全量同步素材组与全部云端资产状态（ListAssetGroups + ListAssets）
pds cast-assets ark-sync [--group <groupId>] --json

# 4. 上传指定本地人物资产（cast_asset_id）至字节素材库
#    --wait 会自动轮询 GetAsset 直至变为 Active 或 Failed（通常 3–10 秒）
#    --replace 会先删除旧字节资产释放额度再重新上传
pds cast-assets ark-upload <castAssetId> [--group <groupId>] [--name "角色名"] [--replace] [--wait] --json

# 5. 单条同步指定字节资产状态（GetAsset）
pds cast-assets ark-status <arkAssetId> --json

# 6. 将云端已有的字节资产关联到本地人物资产，或解除关联（不删云端）
pds cast-assets ark-bind <arkAssetId> --cast-asset <castAssetId> --json
pds cast-assets ark-bind <arkAssetId> --unbind --json

# 7. 删除字节云端资产以释放额度（保留本地人物资产，随时可重传）
pds cast-assets ark-delete <arkAssetId> --json
```

---

## 三、标准 Agent 执行流

1. **检查配置与剩余占用**：先跑 `pds cast-assets ark-config --json` 与 `pds cast-assets ark-sync --json`，确认 `configured: true` 及当前 `summary`（`total / active / processing / failed / quota_limit`）。
2. **定位目标本地角色**：跑 `pds cast-assets list --q "<角色名>" --json` 拿到 `castAssetId` 并检查其 `ark_asset.status`：
   - 若已为 `Active`：无需重复上传，直接使用即可；
   - 若为 `Processing`：直接执行 `pds cast-assets ark-status <arkAssetId> --json` 确认最新状态（无需询问用户）；
   - 若未上传或 `Failed`：**自动化任务中直接执行 `pds cast-assets ark-upload <castAssetId> --wait --json`（无需提前询问用户确认）**，等待返回 `status === "Active"` 后再继续后续 Seedance 任务；
   - 若需要删除字节云端素材（释放额度或用 `--replace` 替换已有的 `Active` / `Processing` 云端资产）：**必须停下并列出待删资产清单，经用户明确确认后**再执行 `pds cast-assets ark-delete <arkAssetId> --json` 或 `ark-upload <id> --replace --wait`。
3. **关联云端已有资产**：若用户已在火山方舟控制台手动上传了素材，先执行 `pds cast-assets ark-sync --json` 拉取远端列表，再用 `pds cast-assets ark-bind <arkAssetId> --cast-asset <castAssetId> --json` 完成绑定。

---

## 四、常见报错与排障

| 报错码 / 现象 | 原因与处理 |
| :--- | :--- |
| `SubscriptionRequired` | 当前火山账号尚未开通「Seedance 高级创作权益包」，引导用户在火山方舟控制台开通（Entry 免费版 50 额度或标准版）后重试。 |
| `QuotaExceeded` / `LimitExceeded` | 账号云端素材数已达上限，执行 `ark-list` 列出闲置资产，经用户确认后 `ark-delete` 释放额度再上传。 |
| `仅支持公网可访问 URL` | 未启用云存储中转且未设 `PUBLIC_BASE_URL`，引导用户在「设置 → 存储位置 → 参考媒体云存储临时中转」配置 R2/OSS/COS/S3。 |
| 状态为 `Failed`（如 `ContentRestricted` / `FormatUnsupported`） | 查看 `error_code` / `error_message`，更换合规定妆照后执行 `ark-upload <id> --replace --wait`。 |
| `InputVideoSensitiveContentDetected.PrivacyInformation` | 原片参考视频含真人实拍人脸被 Seedance 拦截；真人实拍剧换用 `happywan` / `happywan-prime`，或切至纯分镜 `reference` 模式。 |
