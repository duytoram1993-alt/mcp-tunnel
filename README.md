# mcp-tunnel

**Antigravity Plugin & MCP Server (`v1.4.0`)** kết nối **Antigravity (`agy` — Gemini Neon, vai trò Lead Architect/Reviewer)** với **OpenCode (DeepSeek / các model trên OpenCode, vai trò Support Worker)** qua giao thức **Structured Append-Only Markdown** ngay trong workspace dự án — đi kèm **Eager Tools + Lifecycle Enforcement Hooks (`SessionStart` / `PreToolUse`)** và **Dashboard điều khiển trực tiếp 2 tab (`Tunnel` + `Context Mode`)** tối ưu cho cả Desktop Sidecar và Mobile Split-Screen.

---

## Kiến trúc & Luồng hoạt động

```text
User Request
   │
   ▼
agy (Neon - Lead) ──► [tunnel-planner: 4-Gate Triage & Atomic Slicing]
   │
   ├─ Không qua 4 cổng / PAUSED ──► Neon tự xử lý trực tiếp
   │
   └─ Qua 4 cổng (Bulk · Decided · Verifiable · Contained)
         │
         ▼
   tunnel_create_task / tunnel_append_md ──► <workspace>/.tunnel/<task_id>.md
         │                                               ▲
         ▼                                               │
   tunnel_send_ok ──► mcp-tunnel (spawn ngầm `opencode run`) ──► OpenCode Model
         │                                               │
         ▼                                               ▼
   --wait (0-token background) / tunnel_wait_reply ◄── Delta Markdown + Telemetry
         │
         ▼
   Neon Review 2 tầng (Spec + Diff/Test thật) ──► apply_slot / close
```

---

## Tính năng nổi bật

### 1. Mandatory Default-Delegate, Eager Tools & Enforcement Hooks (`v1.4.0`)
Đóng gói sẵn bộ **4 Eager Tools + 1 Lifecycle Hook + 2 Skills + 1 Rule** trong `plugin/`:
- **4 Eager MCP Tools**: `tunnel_create_task`, `tunnel_append_md`, `tunnel_send_ok`, `tunnel_manage_tasks` được cấu hình `"eager": true` trong `plugin/mcp_config.json` để hiện thẳng thành native tools (không cần đọc schema vòng vèo).
- **Lifecycle Hooks ([plugin/hooks.json](./plugin/hooks.json) + [plugin/hooks/tunnel-gate.mjs](./plugin/hooks/tunnel-gate.mjs))**:
  - `SessionStart`: Tiêm 1 dòng trạng thái live (`ACTIVE/PAUSED`, Primary/Fallback model, slot) vào đầu phiên.
  - `PreToolUse` (`write_file|edit_file`): Khi Dashboard đang **`ACTIVE`**, chặn mềm **1 lần** nếu Neon định tự viết file code/SQL/VBA/UI/script dài **≥ 50 dòng** (hoặc sửa **≥ 60 dòng**) để nhắc giao qua `mcp-tunnel`. Tự động cho qua với tài liệu/config (`.md`, `.json`, `.yaml`, artifacts, `.tunnel/*`), khi Dashboard **`PAUSED`**, hoặc khi Neon gọi lại lần 2 cho ngoại lệ hợp lệ (chống kẹt vòng lặp).
- **`AGENTS.md` Rule (Default-Delegate + 6 Never-Delegate Exceptions)**: Mặc định bắt buộc giao bulk code ≥ ~40 dòng cho OpenCode; chỉ giữ ở Neon khi thuộc 1 trong 6 ngoại lệ (debug sâu chưa rõ nguyên nhân gốc, thiết kế/yêu cầu còn mơ hồ, auth/security/billing, thao tác hạ tầng/Git phá hủy, sửa nhỏ `< ~40` dòng, hoặc Dashboard `PAUSED`/OpenCode lỗi).
- **`tunnel-planner` & `deepseek-tunnel`**: Chia yêu cầu nhiều file thành **Atomic Slices** theo 4 cổng (`Bulk`, `Decided`, `Verifiable`, `Contained`), trao đổi tiếng Anh ngắn gọn, bắt buộc báo cáo **`Skipped`** & **`Risks`** trong mục `### Review Notes` của file bàn giao, và review 2 tầng (Spec + Diff/Test thật).

### 2. Dashboard điều khiển kép (`Tunnel` + `Context Mode`)
Chạy được ở cả 2 chế độ từ cùng 1 server ([plugin/sidecars/dashboard/server.mjs](./plugin/sidecars/dashboard/server.mjs)):
- **Antigravity Sidecar**: Hiển thị trực tiếp trong Auxiliary Pane của Antigravity Desktop.
- **Standalone Web Server (`127.0.0.1:8766`)**: Chạy nền qua `systemd --user` để dùng từ điện thoại (`agy remote-control` + reverse proxy như YunoHost / Nginx / Caddy).
- **Zero-CDN & Mobile Split-Screen Ready**: 100% inline CSS/JS (tương thích CSP nghiêm ngặt), giao diện siêu gọn (~180px chiều cao) vừa khít nửa trên màn hình chia đôi điện thoại mà không cần cuộn.

| Tab | Tính năng điều khiển trực tiếp |
| :--- | :--- |
| **`Tunnel`** | • Nút gạt nóng **`ACTIVE / PAUSED`** (áp dụng tức thì vào `~/.mcp-tunnel/config.json`, không cần restart `agy`)<br>• Chọn **`Primary`** & **`Fallback Model`** động từ `opencode models` (lọc/sắp xếp sẵn model `[FREE]`)<br>• Bật/tắt **`Paid Fallback`** và chuyển nhanh **`1 / 2 slots`**<br>• Drawer **`Sess`**: Xem & reset Sticky Sessions, xem/xóa cooldown `429`<br>• Drawer **`Tasks`**: Xem nhanh các task gần đây (slot, model, tokens, trạng thái) |
| **`Ctx`** *(Context Mode)* | • Nút gạt nóng **`ACTIVE / PAUSED`** (ghi trực tiếp `~/.context-mode/agy-settings.json`)<br>• Badge thống kê thời gian thực **`-XX% · N src`** (tỷ lệ context tiết kiệm & số source đã index trong SQLite `~/.context-mode/projects/*/context.db`)<br>• Chỉnh nhanh **`Cutoff`** (`Off / 8KB / 16KB / 32KB / 64KB`), **`AutoIdx`** (`Off / 2MB / 5MB / 10MB`), checkbox **`Shell`** (`overwriteShell`)<br>• Thanh chip **`Skip`**: bật/tắt miễn index theo loại file (`Img`, `Doc`, `Media`, `Zip`, `3D`, `MD`, `Data`)<br>• Drawer **`Sources (N)`**: xem các nguồn vừa được lập chỉ mục |

> **Pause Guard tại tầng MCP Tool**: Khi gạt sang `PAUSED`, các tool khởi chạy mới (`tunnel_create_task`, `tunnel_send_ok`) sẽ tự động chặn và trả về thông báo ngắn để Neon tự xử lý trực tiếp ngay lập tức.

### 3. Live Config, Auto-Fallback 429 & Cooldown
- Chuỗi model mặc định (`TUNNEL_MODEL_CHAIN` hoặc `~/.mcp-tunnel/config.json`):
  1. `opencode/deepseek-v4.1-flash-free` (ưu tiên miễn phí trước)
  2. `deepseek/deepseek-flash` (tự chuyển khi bản free gặp `429` / `rate limit` / `quota exceeded`)
- Khi bản free chạm giới hạn, `mcp-tunnel` ghi cooldown mặc định **30 phút** vào `~/.mcp-tunnel/quota-state.json` để các lượt kế tiếp đi thẳng sang fallback mà không lãng phí thời gian thử lại; hết cooldown tự ưu tiên lại model free.
- Lỗi code/test bình thường **không** kích hoạt fallback sang model tính phí.

### 4. Sticky Sessions & Proactive Auto-Compact (`>= 75%`)
- **Sticky Workspace Session**: Lưu phiên theo từng cặp `(workspace, slot, model)` tại `<workspace>/.tunnel/.state/sessions.json` giúp tái sử dụng OpenCode session đang ấm cache (đạt prompt cache hit rất cao). Model free và model fallback giữ session tách biệt.
- **Proactive Auto-Compact**: Đọc số token thực tế từ sự kiện `step_finish` của OpenCode. Khi context đạt **`>= 75%`** của `TUNNEL_CONTEXT_LIMIT` (mặc định `150,000 / 200,000` tokens), `mcp-tunnel` gọi ngầm `opencode api session.compact` ngay sau khi hoàn tất lượt mà không chặn Neon.

### 5. Smart 2-Tier Watchdog, 60s Wrap-Up Steer & Background Wait (`--wait`)
- **2-Tier Watchdog + SQLite Liveness**: Áp dụng **`TUNNEL_IDLE_TIMEOUT_SEC=180`** (tự reset khi có output mới **và** kiểm tra trực tiếp `time_updated` theo đúng `sessionId` trong `opencode.db` bằng `node:sqlite` để không kill nhầm khi model suy luận dài) kết hợp trần tổng **`TUNNEL_TURN_TIMEOUT_SEC=600`**.
- **60s Graceful Wrap-Up Countdown (`TUNNEL_WRAPUP_LEAD_SEC=60`)**: Khi còn **60 giây** trước trần `turnTimeoutSec`, `mcp-tunnel` tự gọi `opencode api session.synthetic (delivery: "steer", resume: false)` nhắc DeepSeek dừng mở việc mới, giữ file sạch và viết ngay bàn giao **`CHECKPOINT:`** (`tunnel_append_md` → `tunnel_send_ok`) để Neon nối tiếp Round kế tiếp hoặc chốt luôn — tránh mất công và lãng phí token. Dashboard cũng hiện đồng hồ đếm ngược live trên card slot (`⏱ 7m42s` → `⚠ bàn giao 48s`).
- **0-Token Background Wait**: Sau `tunnel_send_ok`, Neon có thể chạy ngầm:
  ```bash
  node /path/to/mcp-tunnel/dist/index.js --wait <task_id> --workspace <ws> --timeout 600
  ```
  để tự thức dậy khi worker báo `ok`, không tốn token polling và cho phép Neon xử lý song song việc độc lập khác.

### 6. 2 Sticky Slots song song (`s1` + `s2`) & Auto-Worktree 0-bước
- Mặc định luôn chạy 1 slot `s1` trên workspace chính.
- Khi `s1` đang bận và model free không cooldown `429`, task thứ 2 tự gán vào **`s2`** (sticky session riêng `s2::<model>`):
  - `read_only=true` → chạy trực tiếp chế độ `shared` (không cần merge).
  - Có sửa code trong Git repo → tự cách ly vào **Persistent Worktree** `<workspace>/.tunnel/worktrees/s2` (nhánh `tunnel/s2`, tự symlink `node_modules`, tự sync `HEAD`). Sau khi review xong gọi `apply_slot` để gộp hoặc `discard_slot` để hủy.
  - Workspace không có Git → yêu cầu khai báo `owned_paths` không chồng chéo.
- Tự động hạ về **1 slot** khi model free đang trong cooldown `429`.

---

## Cấu trúc Repository

```text
mcp-tunnel/
├── src/                                  # Mã nguồn TypeScript của MCP server
│   ├── index.ts                          # Entrypoint MCP stdio + CLI `--wait`
│   ├── tools.ts                          # Định nghĩa 6 MCP tools + Pause Guard
│   ├── opencode-runner.ts                # Spawn `opencode run`, 2-tier watchdog, 429 fallback, 75% compact
│   ├── config.ts                         # Load env + live reload ~/.mcp-tunnel/config.json
│   ├── store.ts                          # Task state, sticky sessions, delta cursor
│   ├── worktree.ts                       # Persistent git worktree cho slot s2
│   ├── markdown.ts                       # Structured Append-Only Markdown parser/writer
│   ├── lock.ts                           # File lock chống race condition
│   ├── types.ts                          # Shared TypeScript types
│   └── test/tunnel.test.ts               # Bộ unit/integration tests (21 test cases)
├── plugin/                               # Antigravity Plugin trọn gói (v1.4.0)
│   ├── plugin.json                       # Manifest plugin
│   ├── mcp_config.json                   # Cấu hình MCP server `hub` (4 eager tools)
│   ├── hooks.json                        # Lifecycle hooks (SessionStart + PreToolUse)
│   ├── hooks/tunnel-gate.mjs             # Soft-gate chống Neon tự gõ bulk code khi ACTIVE
│   ├── assets/icon.svg                   # Icon plugin & favicon dashboard
│   ├── rules/AGENTS.md                   # Mandatory Default-Delegate Policy + 6 ngoại lệ
│   ├── skills/
│   │   ├── tunnel-planner/SKILL.md       # Skill chia Atomic Slices & chọn routing tier
│   │   └── deepseek-tunnel/SKILL.md      # Skill giao việc & review 2 tầng qua mcp-tunnel
│   └── sidecars/dashboard/               # Dashboard kép (MCP Tunnel + Context Mode)
│       ├── sidecar.json
│       ├── server.mjs                    # Node >=22 (dùng built-in `node:sqlite`)
│       └── index.html                    # Giao diện zero-CDN tối ưu mobile split-screen
├── templates/
│   ├── systemd/mcp-tunnel-dashboard.service  # Unit systemd --user cho dashboard standalone
│   ├── agy-skill/SKILL.md                # Template cài lẻ không qua plugin
│   └── agy-rule/GEMINI.md                # Template rule lẻ
├── INSTALL_OPENCODE.md                   # Hướng dẫn cài đặt phía OpenCode (role `deepseek`)
└── package.json
```

---

## Bộ 6 MCP Tools

| Tool | Tải trên `agy` | Bên gọi | Chức năng |
| :--- | :---: | :--- | :--- |
| `tunnel_create_task` | **Eager** | Neon | Tạo `<workspace>/.tunnel/<task_id>.md` với YAML frontmatter + Round 1 (chịu kiểm soát Pause Guard) |
| `tunnel_append_md` | **Eager** | Cả 2 bên | Ghi nối an toàn (có file lock) với mốc `<!-- TUNNEL:TURN ... -->` |
| `tunnel_send_ok` | **Eager** | Cả 2 bên | Neon: kích hoạt `opencode run` ngầm; Worker: báo hoàn thành lượt cho Neon |
| `tunnel_manage_tasks` | **Eager** | Cả 2 bên | `list`, `status`, `close`, `compact`, `session_status`, `reset_session`, `apply_slot`, `discard_slot`, `quota_status`, `clear_cooldown` |
| `tunnel_wait_reply` | Lazy | Neon | Đợi `ok` (khung 45s tránh MCP timeout), trả về **chỉ phần delta mới** + session/context telemetry (thường dùng CLI `--wait` thay thế) |
| `tunnel_read_task` | Lazy | Cả 2 bên | Đọc phần mới kể từ lần đọc trước (`only_new=true`) hoặc toàn bộ file |

---

## Dashboard HTTP API (Standalone & Sidecar)

| Endpoint | Method | Chức năng |
| :--- | :--- | :--- |
| `/` | `GET` | Giao diện HTML 2 tab (`Tunnel` \| `Ctx`) |
| `/health` | `GET` | Healthcheck JSON (`{ ok: true, service, port }`) |
| `/api/state` | `GET` | Trạng thái config, cooldown 429, effective slots, sticky sessions, recent tasks |
| `/api/toggle` | `POST` | Đảo trạng thái `enabled` (`ACTIVE` ↔ `PAUSED`) của `mcp-tunnel` |
| `/api/models` | `GET` | Lấy danh sách model khả dụng từ `opencode models` (hỗ trợ `?refresh=1`) |
| `/api/config` | `POST` | Cập nhật `modelChain`, `allowPaidFallback`, `maxSlots`, ... vào `~/.mcp-tunnel/config.json` |
| `/api/clear-cooldown` | `POST` | Xóa cooldown 429 (theo model hoặc tất cả) |
| `/api/reset-session` | `POST` | Xóa sticky session của một `(workspace, slot, model)` |
| `/api/ctx/state` | `GET` | Đọc cấu hình `~/.context-mode/agy-settings.json` và telemetry SQLite của Context Mode |
| `/api/ctx/toggle` | `POST` | Đảo trạng thái `paused` của Context Mode |
| `/api/ctx/config` | `POST` | Cập nhật `cutoffBytes`, `maxAutoIndexBytes`, `overwriteShell`, `toggleCategory` |

---

## Cài đặt nhanh

> **Yêu cầu**: Node.js `>= 20` cho MCP server (khuyến nghị Node.js `>= 22.5` / `v24` để Dashboard dùng built-in `node:sqlite` đọc telemetry Context Mode không cần native addon) và `opencode` đã cấu hình sẵn.

### 1. Build & chạy test
```bash
npm install
npm run build
npm test
```

### 2. Cài trên Antigravity (`agy` — dạng Plugin, khuyến nghị)
1. Thay đường dẫn mẫu (`node`, `opencode`, `dist/index.js`) cho đúng máy của bạn trong `plugin/mcp_config.json`, `plugin/hooks.json`, `plugin/sidecars/dashboard/sidecar.json` và `plugin/skills/deepseek-tunnel/SKILL.md`.
2. Copy thư mục `plugin/` vào thư mục plugin của Antigravity và kiểm tra tính hợp lệ:
   ```bash
   cp -r plugin ~/.gemini/config/plugins/mcp-tunnel
   agy plugin validate ~/.gemini/config/plugins/mcp-tunnel --strict
   ```
3. Plugin tự kích hoạt đồng thời: MCP server `hub` (4 eager tools), **1 Lifecycle Hook** (`SessionStart` + `PreToolUse`), **2 Skills** (`tunnel-planner`, `deepseek-tunnel`), **Rule** `AGENTS.md`, và **Sidecar Dashboard**.
4. Có thể bật/tắt nhanh plugin qua `agy plugin disable mcp-tunnel` / `agy plugin enable mcp-tunnel`.

*(Nếu muốn cài thủ công rời từng thành phần không dùng plugin, có thể tham khảo `plugin/mcp_config.json`, `templates/agy-skill/SKILL.md` và `templates/agy-rule/GEMINI.md`.)*

### 3. Chạy Dashboard Standalone (dùng trên điện thoại qua Reverse Proxy)
Khi dùng `agy remote-control` trên điện thoại, Antigravity Sidecar không mở web UI trực tiếp — bạn chạy luôn `server.mjs` dưới dạng service nền bằng `systemd --user`:

```bash
mkdir -p ~/.config/systemd/user
cp templates/systemd/mcp-tunnel-dashboard.service ~/.config/systemd/user/
# Kiểm tra đường dẫn ExecStart (node & server.mjs) cho đúng user của bạn
systemctl --user daemon-reload
systemctl --user enable --now mcp-tunnel-dashboard.service
systemctl --user status mcp-tunnel-dashboard.service
```

Mặc định service lắng nghe cục bộ tại **`http://127.0.0.1:8766`** (an toàn, không mở thẳng ra ngoài). Sau đó trỏ reverse proxy có sẵn tầng xác thực (ví dụ **YunoHost Redirect App / SSOwat**, Nginx, Caddy hoặc Cloudflare Tunnel) tới `http://127.0.0.1:8766` (ví dụ `https://dashboard.example.com`).

> Nếu muốn service luôn sống kể cả khi đã thoát SSH, bật linger: `sudo loginctl enable-linger $USER`.

### 4. Cài phía OpenCode (`role: deepseek`) & Plugin bắt buộc `ponytail`
> [!IMPORTANT]
> **Bắt buộc cài plugin [`@dietrichgebert/ponytail`](https://github.com/DietrichGebert/ponytail) trên OpenCode** để worker (DeepSeek) tự động giữ kỷ luật code tối giản và luôn xuất đầy đủ mục **`Skipped`** (phần chưa test/ngoài phạm vi) và **`Risks`** (rủi ro biên/regression tiềm ẩn) đưa thẳng vào mục `### Review Notes` của file bàn giao `.tunnel/<task_id>.md`.

Thêm vào `~/.config/opencode/opencode.json`:
```json
{
  "plugins": [
    "@dietrichgebert/ponytail"
  ]
}
```
Xem hướng dẫn tự cài đặt đầy đủ cho OpenCode tại **[INSTALL_OPENCODE.md](./INSTALL_OPENCODE.md)**.

---

## Cấu hình Live & Biến môi trường

### File cấu hình nóng (`~/.mcp-tunnel/config.json`)
`mcp-tunnel` đọc lại file này trước mỗi lượt chạy nên mọi thay đổi từ Dashboard có hiệu lực **ngay lập tức** (ưu tiên cao hơn biến môi trường):
```json
{
  "enabled": true,
  "modelChain": [
    "opencode/deepseek-v4.1-flash-free",
    "deepseek/deepseek-flash"
  ],
  "allowPaidFallback": true,
  "freeCooldownMinutes": 30,
  "maxSlots": 2
}
```

### Biến môi trường

| Biến | Mặc định | Ý nghĩa |
| :--- | :--- | :--- |
| `TUNNEL_ROLE` | `neon` | Vai trò server (`neon` hoặc `deepseek`, hoặc truyền `--role`) |
| `TUNNEL_MODEL_CHAIN` | `opencode/deepseek-v4.1-flash-free,deepseek/deepseek-flash` | Danh sách model ưu tiên cách nhau bằng dấu phẩy |
| `TUNNEL_ALLOW_PAID_FALLBACK` | `true` | `false` nếu chỉ muốn dùng model đầu tiên |
| `TUNNEL_FREE_COOLDOWN_MINUTES` | `30` | Thời gian (phút) tạm bỏ qua model free sau khi dính lỗi quota `429` |
| `TUNNEL_MAX_ROUNDS` | `5` | Số vòng trao đổi tối đa cho 1 task |
| `TUNNEL_TURN_TIMEOUT_SEC` | `600` | Trần timeout tổng tối đa (giây) cho 1 lượt `opencode run` |
| `TUNNEL_WRAPUP_LEAD_SEC` | `60` | Đếm ngược trước trần (giây) để gửi `session.synthetic` (`steer`) nhắc DeepSeek viết bàn giao `CHECKPOINT:` (`0` để tắt) |
| `TUNNEL_IDLE_TIMEOUT_SEC` | `180` | Idle/stall timeout (giây): tự reset khi có output mới hoặc `opencode.db` `time_updated` của `sessionId` vẫn đang tăng |
| `TUNNEL_MAX_SLOTS` | `2` | Số slot song song tối đa (`1` hoặc `2`; tự hạ về `1` khi model free cooldown `429`) |
| `TUNNEL_CONTEXT_LIMIT` | `200000` | Giới hạn context window (tokens) của model support |
| `TUNNEL_COMPACT_THRESHOLD` | `0.75` | Ngưỡng tỉ lệ context (`0.1`–`0.99`) tự kích hoạt `session.compact` ngầm |
| `OPENCODE_BIN` | tự dò `~/.opencode/bin/opencode` | Đường dẫn binary `opencode` |
| `TUNNEL_GLOBAL_DIR` | `~/.mcp-tunnel` | Thư mục lưu `config.json`, `index.json`, `quota-state.json` |
| `HOST` / `PORT` | `127.0.0.1` / `8766` | Địa chỉ lắng nghe của Dashboard khi chạy chế độ standalone |
| `CONTEXT_MODE_AGY_SETTINGS` | `~/.context-mode/agy-settings.json` | Đường dẫn file cấu hình của Context Mode cho tab `Ctx` trên Dashboard |
| `TUNNEL_HOOK_WRITE_THRESHOLD` | `50` | Ngưỡng số dòng `write_file` kích hoạt chặn mềm 1 lần của hook `PreToolUse` (có thể ghi đè qua `hookWriteThreshold` trong `config.json`) |
| `TUNNEL_HOOK_EDIT_THRESHOLD` | `60` | Ngưỡng số dòng `edit_file` kích hoạt chặn mềm 1 lần của hook `PreToolUse` (có thể ghi đè qua `hookEditThreshold` trong `config.json`) |
