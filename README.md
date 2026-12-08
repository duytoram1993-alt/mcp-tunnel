# mcp-tunnel

MCP server dạng tunnel kết nối **Antigravity (`agy` — Gemini Neon, vai trò Lead)** với **OpenCode (DeepSeek, vai trò Support)** qua giao thức **Structured Append-Only Markdown** đặt ngay trong workspace dự án, kèm cơ chế **tự chạy ngầm `opencode run`** và **tự động fallback khi model free hết hạn mức**.

## Kiến trúc & Luồng hoạt động

```text
agy (Neon - Lead) ──► tunnel_create_task / tunnel_append_md ──► <workspace>/.tunnel/<task_id>.md
       │                                                                   ▲
       ▼                                                                   │
tunnel_send_ok ──► mcp-tunnel (spawn ngầm `opencode run --auto`) ──► DeepSeek (OpenCode)
       │                                                                   │
       ▼                                                                   ▼
tunnel_wait_reply ◄── trả CHỈ phần Markdown mới viết nối ◄──────── tunnel_send_ok
```

### Tự động Fallback Model & Tự động Compact Session (>= 75% context)
- Chuỗi model mặc định (`TUNNEL_MODEL_CHAIN`):
  1. `opencode/deepseek-v4.1-flash-free` (ưu tiên chạy miễn phí trước)
  2. `deepseek/deepseek-flash` (tự động chuyển sang khi bản free trả lỗi `429` / `rate limit` / `quota exceeded`)
- Khi bản free chạm limit, `mcp-tunnel` đặt cooldown mặc định **30 phút** trong `~/.mcp-tunnel/quota-state.json` để các lượt kế tiếp đi thẳng sang `deepseek/deepseek-flash` mà không tốn thời gian thử lại; hết cooldown tự ưu tiên lại bản free.
- Lỗi code/test bình thường **không** kích hoạt fallback sang model tính phí.
- **English-only handoff**: Mọi prompt, báo cáo Markdown và summary trao đổi giữa Neon và DeepSeek đều dùng **tiếng Anh ngắn gọn** để giảm token.
- **Sticky Workspace Session (Giữ Prompt Cache Hit cao)**: `mcp-tunnel` lưu sticky session theo từng cặp `(workspace, model)` tại `<workspace>/.tunnel/.state/sessions.json`. Các task nối tiếp trong cùng dự án sẽ **tự động tái sử dụng đúng session OpenCode đang ấm cache** (kèm prompt tiếp nối ngắn gọn) thay vì mở session mới liên tục, giúp giảm mạnh cache miss và hạn chế lỗi 429. Model free và model fallback giữ 2 sticky session riêng nên không làm hỏng cache của nhau.
- **Proactive Auto-Compact (>= 75%)**: Sau mỗi lượt chạy, `mcp-tunnel` đọc số token thực tế từ sự kiện `step_finish` của OpenCode. Nếu context đạt **>= 75%** của `TUNNEL_CONTEXT_LIMIT` (mặc định `150,000 / 200,000` tokens), `mcp-tunnel` lập tức gọi ngầm `opencode api session.compact` ngay khi xong lượt (không chặn Neon) để giữ nguyên session đó nhưng nhẹ context, không phải chờ chạm 200k mới compact.
- **Background Wait (`--wait`) & làm việc song song**: Sau `tunnel_send_ok`, `agy` có thể chạy `node dist/index.js --wait <task_id> --workspace <ws> --timeout 600` dưới nền (0 token polling, tự đánh thức khi DeepSeek báo `ok`) để Neon lập tức lên plan/xử lý việc độc lập kế tiếp trong lúc DeepSeek đang code.
- **2 Sticky Slots song song (`s1` + `s2`) & Auto-Worktree 0-bước**: Mặc định luôn chạy 1 slot `s1` trên workspace chính. Khi `s1` đang bận (và model free không cooldown 429), task thứ 2 tự gán `s2` với sticky session riêng `s2::<model>`:
  - `read_only=true` → tự chạy `shared` (không cần merge).
  - Có sửa code trong Git repo → tự tách vào **Persistent Worktree** `<workspace>/.tunnel/worktrees/s2` (nhánh `tunnel/s2`, tự symlink `node_modules`, tự sync `HEAD`), sau khi duyệt gọi `apply_slot` hoặc `discard_slot`.
  - Workspace không có Git → bắt buộc `owned_paths` không trùng nhau mới cho chạy song song.

## Bộ 6 MCP Tools

| Tool | Bên gọi | Chức năng |
| :--- | :--- | :--- |
| `tunnel_create_task` | Neon | Tạo `<workspace>/.tunnel/<task_id>.md` với YAML frontmatter + Round 1 |
| `tunnel_append_md` | Cả 2 bên | Ghi nối an toàn (file lock) với mốc `<!-- TUNNEL:TURN ... -->` |
| `tunnel_send_ok` | Cả 2 bên | Neon: kích hoạt `opencode run` ngầm; DeepSeek: báo hoàn thành cho Neon |
| `tunnel_wait_reply` | Neon | Đợi `ok` (khung 45s tránh MCP timeout), trả về **chỉ phần delta mới** + session/context telemetry |
| `tunnel_read_task` | Cả 2 bên | Đọc phần mới kể từ lần đọc trước (`only_new=true`) hoặc toàn bộ file |
| `tunnel_manage_tasks` | Cả 2 bên | `list`, `status`, `close`, `compact`, `session_status`, `reset_session`, `apply_slot`, `discard_slot`, `quota_status`, `clear_cooldown` |

## Cài đặt nhanh

### 1. Build project
```bash
npm install
npm run build
npm test
```

### 2. Cài trên Antigravity (`agy` — dạng Plugin kèm Sidecar Dashboard, khuyến nghị)
Copy thư mục `plugin/` vào `~/.gemini/config/plugins/mcp-tunnel/` (đã đóng gói sẵn MCP server + 2 Skills `tunnel-planner` & `deepseek-tunnel` + Rule `AGENTS.md` + Sidecar Dashboard UI):
- Bật/tắt nóng **Active / Paused** ngay trên thanh Auxiliary Pane (**MCP Tunnel**) mà không cần restart `agy`.
- Chọn trực tiếp **Primary Model** & **Fallback Model** từ danh sách `opencode models` (áp dụng ngay lập tức vào `~/.mcp-tunnel/config.json`).
- Tắt hẳn toàn bộ plugin qua **Settings → Plugins** hoặc `agy plugin disable mcp-tunnel`.
- Kiểm tra tính hợp lệ plugin: `agy plugin validate ~/.gemini/config/plugins/mcp-tunnel --strict`.

*(Hoặc cài thủ công riêng MCP vào `~/.gemini/config/mcp_config.json` nếu không dùng plugin):*
```json
{
  "mcpServers": {
    "mcp-tunnel": {
      "command": "/home/<user>/.local/bin/node",
      "args": ["/abs/path/to/mcp-tunnel/dist/index.js", "--role", "neon"],
      "disabled": false,
      "env": {
        "TUNNEL_ROLE": "neon",
        "TUNNEL_MODEL_CHAIN": "opencode/deepseek-v4.1-flash-free,deepseek/deepseek-flash",
        "TUNNEL_ALLOW_PAID_FALLBACK": "true",
        "TUNNEL_FREE_COOLDOWN_MINUTES": "30",
        "PATH": "/home/<user>/.opencode/bin:/home/<user>/.local/bin:/usr/local/bin:/usr/bin:/bin"
      }
    }
  }
}
```
Cài Skill & Rule tối ưu token cho Neon:
- Copy `templates/agy-skill/SKILL.md` → `~/.gemini/config/skills/deepseek-tunnel/SKILL.md`
- Copy `templates/agy-rule/GEMINI.md` → `~/.gemini/config/GEMINI.md` (hoặc gộp vào `GEMINI.md` hiện có)

### 3. Cài trên OpenCode (`deepseek` — role `deepseek`)
Xem hướng dẫn tự cài đầy đủ cho DeepSeek tại **[INSTALL_OPENCODE.md](./INSTALL_OPENCODE.md)**.

## Biến môi trường cấu hình

| Biến | Mặc định | Ý nghĩa |
| :--- | :--- | :--- |
| `TUNNEL_ROLE` | `neon` | Vai trò server (`neon` hoặc `deepseek`, hoặc truyền `--role`) |
| `TUNNEL_MODEL_CHAIN` | `opencode/deepseek-v4.1-flash-free,deepseek/deepseek-flash` | Danh sách model ưu tiên cách nhau bằng dấu phẩy |
| `TUNNEL_ALLOW_PAID_FALLBACK` | `true` | `false` nếu chỉ muốn dùng model đầu tiên |
| `TUNNEL_FREE_COOLDOWN_MINUTES` | `30` | Thời gian tạm bỏ qua model free sau khi dính lỗi quota |
| `TUNNEL_MAX_ROUNDS` | `5` | Số vòng trao đổi tối đa cho 1 task |
| `TUNNEL_TURN_TIMEOUT_SEC` | `600` | Trần timeout tổng tối đa (giây) cho 1 lượt `opencode run` |
| `TUNNEL_IDLE_TIMEOUT_SEC` | `180` | Idle/stall timeout (giây): tự reset mỗi khi có output mới; chỉ kill sớm nếu đứng im không có byte nào |
| `TUNNEL_MAX_SLOTS` | `2` | Số slot song song tối đa (`1` hoặc `2`; tự hạ về `1` khi model free cooldown 429) |
| `TUNNEL_CONTEXT_LIMIT` | `200000` | Giới hạn context window (tokens) của model support |
| `TUNNEL_COMPACT_THRESHOLD` | `0.75` | Ngưỡng tỉ lệ context (0.1–0.99) tự kích hoạt `session.compact` ngầm sau mỗi lượt |
| `OPENCODE_BIN` | tự dò `~/.opencode/bin/opencode` | Đường dẫn binary `opencode` |
| `TUNNEL_GLOBAL_DIR` | `~/.mcp-tunnel` | Thư mục lưu `index.json` và `quota-state.json` dùng chung |
