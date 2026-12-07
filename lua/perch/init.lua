local M = {}
local target
local draft_number = 0

local function display(value, fallback)
  return type(value) == "string" and value ~= "" and value or fallback
end

local function describe(session)
  return string.format(
    "%s | %s | %s | %s | %s",
    display(session.provider, "?"),
    display(session.title, "(untitled)"),
    display(session.status, "unknown"),
    display(session.cwd, "(no directory)"),
    session.id
  )
end

function M.bind()
  if vim.fn.executable("perch") == 0 then
    vim.notify("Perch: 找不到 perch 命令", vim.log.levels.ERROR)
    return
  end
  vim.system({ "perch", "list", "--json" }, { text = true }, function(result)
    vim.schedule(function()
      local ok, sessions = pcall(vim.json.decode, result.stdout or "")
      if not ok or type(sessions) ~= "table" then
        vim.notify("Perch: 无法读取会话列表: " .. (result.stderr or ""), vim.log.levels.ERROR)
        return
      end
      local choices = {}
      for _, session in ipairs(sessions) do
        if session.kind == "session" and session.send == true and type(session.id) == "string" then
          choices[#choices + 1] = session
        end
      end
      if result.code ~= 0 then
        vim.notify("Perch: 部分会话发现失败: " .. (result.stderr or ""), vim.log.levels.WARN)
      end
      if #choices == 0 then
        vim.notify("Perch: 没有可发送消息的会话", vim.log.levels.WARN)
        return
      end
      vim.ui.select(choices, { prompt = "绑定 Perch 会话", format_item = describe }, function(choice)
        if choice then
          target = choice
          vim.notify("Perch: 已绑定 " .. describe(choice))
        end
      end)
    end)
  end)
end

local function selected_text()
  local mode = vim.fn.mode()
  local first, last = vim.fn.getpos("v"), vim.fn.getpos(".")
  local region_type = mode
  -- 块选的 $ 使用期望列记录行尾，而光标列仅反映当前行长度。
  if mode == "\22" and vim.fn.getcurpos()[5] == vim.v.maxcol then
    local end_col = 0
    for line = math.min(first[2], last[2]), math.max(first[2], last[2]) do
      end_col = math.max(end_col, vim.fn.virtcol({ line, "$" }))
    end
    -- 块选中的 $ 把终点放在当前行的行尾之后。
    local start_col = math.min(vim.fn.virtcol("v", true)[1], vim.fn.virtcol("$"))
    region_type = mode .. math.max(1, end_col - start_col)
  end
  local opts = { type = region_type, exclusive = vim.o.selection == "exclusive" }
  local lines = vim.fn.getregion(first, last, opts)
  local positions = vim.fn.getregionpos(first, last, opts)
  local name = vim.api.nvim_buf_get_name(0)
  local location = name ~= "" and name or "[未命名]"
  local start_line, end_line = positions[1][1][2], positions[#positions][2][2]
  local fence = "```"
  for _, line in ipairs(lines) do
    for ticks in line:gmatch("`+") do
      if #ticks >= #fence then
        fence = string.rep("`", #ticks + 1)
      end
    end
  end
  local result = { "", "", string.format("%s:%d-%d", location, start_line, end_line), fence .. vim.bo.filetype }
  vim.list_extend(result, lines)
  result[#result + 1] = fence
  return result
end

function M.ask(visual)
  if not target then
    vim.notify("Perch: 请先绑定会话", vim.log.levels.WARN)
    return
  end
  -- 草稿固定使用打开时的会话，后续重新绑定不会改变收件人。
  local recipient = target
  local lines = visual and selected_text() or { "" }
  local buf = vim.api.nvim_create_buf(true, true)
  draft_number = draft_number + 1
  local draft_name = "perch://draft/" .. draft_number
  vim.api.nvim_buf_set_name(buf, draft_name)
  vim.bo[buf].buftype = "nofile"
  vim.bo[buf].bufhidden = "hide"
  vim.bo[buf].swapfile = false
  vim.bo[buf].filetype = "markdown"
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modified = true
  local last_sent
  local previous_name
  vim.api.nvim_create_autocmd("BufFilePre", {
    buffer = buf,
    callback = function() previous_name = vim.api.nvim_buf_get_name(buf) end,
  })
  vim.api.nvim_create_autocmd("BufFilePost", {
    buffer = buf,
    callback = function()
      local name = previous_name
      vim.schedule(function()
        if previous_name == name then previous_name = nil end
      end)
    end,
  })

  local function send()
    local message = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
    if not message:match("%S") then
      error("Perch: 消息为空，未发送")
    end
    if message == last_sent then
      vim.bo[buf].modified = false
      return
    end
    local result = vim.system({ "perch", "send", recipient.id, "--stdin", "--json" }, {
      stdin = message,
      text = true,
    }):wait()
    local ok, response = pcall(vim.json.decode, result.stdout or "")
    if result.code ~= 0 or not ok or type(response) ~= "table" or response.accepted ~= true then
      local detail = (result.stderr or ""):gsub("%s+$", "")
      error("Perch: 发送未确认，草稿保留；请先检查目标会话再决定是否重试。" .. detail)
    end
    last_sent = message
    vim.bo[buf].modified = false
    vim.notify("Perch: 消息已提交给 " .. describe(recipient))
  end

  -- :saveas 使用 BufWriteCmd；临时交还给 Neovim 的文件写入逻辑。
  vim.api.nvim_create_autocmd("BufWriteCmd", {
    buffer = buf,
    callback = function(event)
      if event.file == draft_name then
        error("Perch: 请指定文件名保存草稿，或使用 :PerchSend 发送")
      end
      local command = "noautocmd write" .. (vim.v.cmdbang == 1 and "!" or "") .. vim.v.cmdarg
      if event.file ~= vim.api.nvim_buf_get_name(buf) then
        command = command .. " " .. vim.fn.fnameescape(event.file)
      end
      vim.bo[buf].buftype = ""
      local ok, err = pcall(vim.cmd, command)
      vim.bo[buf].buftype = "nofile"
      if not ok then
        -- :saveas 已先重命名缓冲区；写失败时恢复，才能重试同一目标。
        if previous_name and event.file == vim.api.nvim_buf_get_name(buf) then
          local name = previous_name
          previous_name = nil
          vim.api.nvim_buf_set_name(buf, name)
        end
        error(err)
      end
      previous_name = nil
    end,
  })
  vim.api.nvim_buf_create_user_command(buf, "PerchSend", send, {})
  vim.api.nvim_buf_create_user_command(buf, "PerchSendQuit", function()
    send()
    if vim.api.nvim_win_get_config(0).relative ~= "" then
      vim.api.nvim_win_close(0, false)
    end
    vim.api.nvim_buf_delete(buf, {})
  end, {})
  -- 只转换交互式、无参数的 :wq；其他写入命令不会投递消息。
  vim.keymap.set("c", "<CR>", function()
    if vim.fn.getcmdtype() == ":" and vim.fn.getcmdline():match("^%s*wq%s*$") then
      return "<End><C-U>PerchSendQuit<CR>"
    end
    return "<CR>"
  end, { buffer = buf, expr = true, replace_keycodes = true })

  local width = math.max(1, math.min(100, vim.o.columns - 4))
  local height = math.max(1, math.min(20, vim.o.lines - 4))
  vim.api.nvim_open_win(buf, true, {
    relative = "editor",
    width = width,
    height = height,
    row = math.max(0, math.floor((vim.o.lines - height) / 2) - 1),
    col = math.max(0, math.floor((vim.o.columns - width) / 2)),
    style = "minimal",
    border = "rounded",
    title = " Perch: " .. display(recipient.title, recipient.id) .. " ",
    title_pos = "center",
  })
  vim.cmd.startinsert()
end

return M
