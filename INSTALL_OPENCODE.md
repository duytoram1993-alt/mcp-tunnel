# Hướng dẫn tự cài đặt `mcp-tunnel` trên OpenCode (dành cho DeepSeek)

Tài liệu này được viết để **DeepSeek (trên OpenCode)** có thể tự động cài đặt, cấu hình và xác minh `mcp-tunnel` ở vai trò `deepseek` (Support).

---

## Yêu cầu trước khi cài
- Node.js >= 20 (`node -v`)
- OpenCode CLI (`opencode --version`)
- **Bắt buộc cài plugin OpenCode [`@dietrichgebert/ponytail`](https://github.com/DietrichGebert/ponytail)** trong `~/.config/opencode/opencode.json` để có đầy đủ báo cáo **`Skipped`** và **`Risks`** chất lượng cao trong mục `### Review Notes` của file bàn giao.
- Đã clone repo `mcp-tunnel` về máy (hoặc dùng thư mục repo hiện có).

---

## Quy trình tự cài đặt (Thực hiện lần lượt)

### Bước 0: Clone hoặc cập nhật repo `mcp-tunnel`
Nếu chưa có repo trên máy (hoặc cần kéo bản mới nhất):
```bash
git clone https://github.com/duytoram1993-alt/mcp-tunnel.git ~/mcp-tunnel && cd ~/mcp-tunnel
# (Hoặc dùng `gh repo clone duytoram1993-alt/mcp-tunnel ~/mcp-tunnel && cd ~/mcp-tunnel`)
# Nếu đã có sẵn thư mục repo (ví dụ ~/ai-data/mcp-tunnel), chỉ cần:
# cd ~/ai-data/mcp-tunnel && git pull
```

### Bước 1: Xác định đường dẫn repo, `node` và `opencode`
Chạy lệnh sau để lấy đường dẫn tuyệt đối (quan trọng vì OpenCode có thể không nạp đầy đủ `PATH` của shell tương tác):

```bash
export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
REPO_DIR="$(pwd)"
NODE_BIN="$(command -v node || echo "$HOME/.local/bin/node")"
OPENCODE_BIN="$(command -v opencode || echo "$HOME/.opencode/bin/opencode")"

echo "REPO_DIR=$REPO_DIR"
echo "NODE_BIN=$NODE_BIN"
echo "OPENCODE_BIN=$OPENCODE_BIN"
"$NODE_BIN" -v
"$OPENCODE_BIN" --version
```

> Nếu bạn đang đứng ngoài thư mục `mcp-tunnel`, hãy `cd` vào thư mục repo đã clone (ví dụ `cd ~/ai-data/mcp-tunnel` hoặc thư mục bạn vừa `git clone`) rồi chạy lại bước 1.

### Bước 2: Cài dependencies, build và chạy test
```bash
npm install
npm run build
npm test
```
Đảm bảo file `"$REPO_DIR/dist/index.js"` tồn tại và toàn bộ unit test PASS.

### Bước 3: Đăng ký MCP server `mcp-tunnel` vào OpenCode (Global)
Chạy lệnh sau để đăng ký `mcp-tunnel` ở vai trò **`deepseek`**:

```bash
"$OPENCODE_BIN" mcp add \
  --global \
  --env TUNNEL_ROLE=deepseek \
  --env "TUNNEL_GLOBAL_DIR=$HOME/.mcp-tunnel" \
  mcp-tunnel -- "$NODE_BIN" "$REPO_DIR/dist/index.js" --role deepseek
```

> **Lưu ý nếu đã từng đăng ký `mcp-tunnel` trước đó**: Kiểm tra file cấu hình global của OpenCode (thường tại `~/.config/opencode/opencode.json`) và cập nhật mục `mcp.mcp-tunnel` nếu cần trỏ đúng `"$REPO_DIR/dist/index.js"`.

### Bước 3b: Cài plugin bắt buộc `@dietrichgebert/ponytail` trên OpenCode
Để DeepSeek/OpenCode giữ kỷ luật tối giản và luôn ghi rõ mục **`Skipped`** & **`Risks`** vào file bàn giao `.tunnel/<task_id>.md`, **bắt buộc** khai báo plugin [`@dietrichgebert/ponytail`](https://github.com/DietrichGebert/ponytail) trong `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    "@dietrichgebert/ponytail"
  ]
}
```

### Bước 4: Xác minh kết nối MCP trên OpenCode
```bash
"$OPENCODE_BIN" mcp list
```
Kết quả mong đợi phải có dòng:
```text
✓ mcp-tunnel  connected
```

(Tùy chọn) Kiểm tra thêm model fallback đã sẵn sàng trong OpenCode:
```bash
"$OPENCODE_BIN" models | grep -iE "deepseek-v4.1-flash-free|deepseek-flash"
```
Cần thấy cả 2 model:
- `opencode/deepseek-v4.1-flash-free`
- `deepseek/deepseek-flash`

---

## Quy ước làm việc của DeepSeek khi nhận việc qua `mcp-tunnel`

Khi Neon (`agy`) gọi bạn xử lý một task (qua `opencode run`), hãy luôn làm đúng 4 bước sau:

1. **Đọc yêu cầu mới nhất**:
   Gọi `tunnel_read_task(task_id="<id>", workspace="<ws>", only_new=true)` (hoặc đọc trực tiếp `<workspace>/.tunnel/<task_id>.md`).
2. **Thực hiện công việc trong workspace**:
   Code/sửa file đúng phạm vi yêu cầu, chạy build/test để kiểm chứng.
3. **Viết nối báo cáo ngắn gọn bằng TIẾNG ANH vào file Markdown** (KHÔNG sửa các vòng trước):
   Gọi `tunnel_append_md(task_id="<id>", workspace="<ws>", content="...")` theo đúng 4 mục ưu tiên bằng chứng (chỉ dùng tiếng Anh ngắn gọn để tiết kiệm token):
   ```markdown
   ### Summary
   - (2–4 concise English bullets describing what was done)
   ### Changed Files
   - `path/to/file`: brief description of change
   ### Verification
   - `<test/build command>`: PASS / FAIL (brief summary)
   ### Review Notes
   - Skipped: <untested/out-of-scope items, or "none">
   - Risks: <edge cases, regressions, or follow-ups, or "none">
   ```
4. **Báo hoàn thành cho Neon**:
   Bắt buộc gọi `tunnel_send_ok(task_id="<id>", workspace="<ws>", summary="<one-line English summary>")`.

---

## Báo cáo lại cho người dùng sau khi cài xong
Sau khi hoàn thành Bước 1 → Bước 4, báo lại cho người dùng:
- Đường dẫn `$REPO_DIR/dist/index.js` đã build thành công.
- Kết quả `npm test` (PASS).
- Kết quả `opencode mcp list` xác nhận `mcp-tunnel` đã `connected`.
