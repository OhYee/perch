local root = vim.env.PERCH_TEST_ROOT
vim.opt.runtimepath:prepend(root)
local perch = require("perch")
local notices = {}
vim.notify = function(message) notices[#notices + 1] = message end

-- 仅选择具备发送能力的会话，且绑定保存在当前进程。
perch.ask(false)
assert(notices[#notices]:find("请先绑定", 1, true))
local picked
vim.ui.select = function(items, _, callback)
  assert(#items == 2, vim.inspect(items))
  picked = items[1]
  callback(items[1])
end
perch.bind()
assert(vim.wait(5000, function() return picked ~= nil end), "session list timed out")
assert(picked.id == "omp:first")

local function sent()
  local file = io.open(vim.env.PERCH_TEST_OUTPUT, "r")
  if not file then return nil end
  local content = file:read("*a")
  file:close()
  return content
end
local function send_count()
  local file = io.open(vim.env.PERCH_TEST_OUTPUT .. ".count", "r")
  if not file then return 0 end
  local count = 0
  for _ in file:lines() do count = count + 1 end
  file:close()
  return count
end


local function edit_message(message)
  vim.api.nvim_buf_set_lines(0, 0, -1, false, message)
  vim.cmd.stopinsert()
end
local function typed(command)
  vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(":" .. command .. "<CR>", true, false, true), "xt", false)
end

-- 普通提问必须发送用户编辑后的完整多行内容。
perch.ask(false)
edit_message({ "第一行", "second line $(not a command)" })
typed("wq")
assert(sent() == "omp:first\n第一行\nsecond line $(not a command)", vim.inspect(sent()))
perch.ask(false)
edit_message({ "保存一次" })
vim.cmd("PerchSend")
local saved_count = send_count()
typed("wq")
assert(send_count() == saved_count, "wq resent an unchanged draft")


-- 通过真实可视模式快捷键提取字符选区，保留多字节文字。
vim.cmd.enew()
vim.api.nvim_buf_set_name(0, root .. "/selection example.lua")
vim.api.nvim_buf_set_lines(0, 0, -1, false, { "前你好后", "two", "three" })
vim.bo.filetype = "lua"
vim.keymap.set("x", "<F6>", function() perch.ask(true) end)
local keys = vim.api.nvim_replace_termcodes("gg0lv l<F6>", true, false, true)
keys = keys:gsub(" ", "")
vim.api.nvim_feedkeys(keys, "xt", false)
local draft = vim.api.nvim_buf_get_lines(0, 0, -1, false)
assert(draft[3]:find("selection example.lua:1%-1"), vim.inspect(draft))
assert(draft[4] == "```lua" and draft[5] == "你好" and draft[6] == "```", vim.inspect(draft))
vim.api.nvim_buf_set_lines(0, 0, 1, false, { "请解释" })
vim.cmd.stopinsert()
typed("wq")
assert(sent():find("omp:first\n请解释\n\n", 1, true), vim.inspect(sent()))
assert(sent():find("\n你好\n", 1, true), vim.inspect(sent()))

-- 整行和块选都只包含实际选中的内容。
vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("ggVj<F6>", true, false, true), "xt", false)
draft = vim.api.nvim_buf_get_lines(0, 0, -1, false)
assert(draft[5] == "前你好后" and draft[6] == "two", vim.inspect(draft))
vim.cmd.stopinsert()
vim.cmd("bwipeout!")
vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("2G0<C-v>j l<F6>", true, false, true):gsub(" ", ""), "xt", false)
draft = vim.api.nvim_buf_get_lines(0, 0, -1, false)
assert(draft[5] == "tw" and draft[6] == "th", vim.inspect(draft))
vim.cmd.stopinsert()
vim.cmd("bwipeout!")

-- 草稿打开后重新绑定，不得改变该草稿的接收者。
perch.ask(false)
edit_message({ "原会话" })
vim.ui.select = function(items, _, callback) callback(items[2]); picked = items[2] end
perch.bind()
assert(vim.wait(5000, function() return picked.id == "omp:second" end))
typed("wq")
assert(sent() == "omp:first\n原会话", vim.inspect(sent()))

-- 放弃草稿不发送，发送结果未知时保留草稿且不自动重试。
perch.ask(false)
edit_message({ "取消" })
vim.cmd("bwipeout!")
assert(sent() == "omp:first\n原会话")
perch.ask(false)
edit_message({ "失败时保留" })
vim.env.PERCH_TEST_FAIL = "1"
local ok = pcall(vim.cmd, "PerchSendQuit")
assert(not ok, "failed delivery must fail :wq")
assert(vim.bo.buftype == "acwrite", "failed draft was closed")
assert(vim.api.nvim_buf_get_lines(0, 0, -1, false)[1] == "失败时保留")
assert(vim.bo.modified, "failed draft lost modified state")
local failed_buf = vim.api.nvim_get_current_buf()
local failed_count = send_count()
vim.cmd("hide")
assert(vim.api.nvim_buf_is_valid(failed_buf) and vim.fn.buflisted(failed_buf) == 1)
vim.cmd.buffer(failed_buf)
assert(vim.api.nvim_buf_get_lines(0, 0, -1, false)[1] == "失败时保留")
assert(send_count() == failed_count, "hiding or restoring retried delivery")
vim.env.PERCH_TEST_FAIL = nil
typed("wq")
assert(sent() == "omp:second\n失败时保留")
assert(not vim.api.nvim_buf_is_valid(failed_buf))

-- 即使进程成功退出，未确认投递也不能自动重发或丢弃草稿。
perch.ask(false)
edit_message({ "投递状态未知" })
vim.env.PERCH_TEST_FAIL = "unknown"
assert(not pcall(vim.cmd, "PerchSendQuit"))
local unknown_buf = vim.api.nvim_get_current_buf()
local unknown_count = send_count()
vim.cmd("hide")
vim.cmd.buffer(unknown_buf)
assert(vim.api.nvim_buf_get_lines(0, 0, -1, false)[1] == "投递状态未知")
assert(send_count() == unknown_count)
vim.env.PERCH_TEST_FAIL = nil
vim.cmd("bwipeout!")

vim.bo.modified = false
-- 一般写入和批量写入不得投递；隐藏后可通过缓冲区列表恢复。
perch.ask(false)
edit_message({ "未发送草稿" })
local pending_buf = vim.api.nvim_get_current_buf()
local pending_count = send_count()
pcall(vim.cmd, "wall")
pcall(vim.cmd, "write")
pcall(vim.cmd, "wq " .. vim.fn.fnameescape(vim.env.PERCH_TEST_OUTPUT .. ".wq"))
pcall(vim.cmd, "write " .. vim.fn.fnameescape(vim.env.PERCH_TEST_OUTPUT .. ".file"))
pcall(vim.cmd, "saveas " .. vim.fn.fnameescape(vim.env.PERCH_TEST_OUTPUT .. ".saveas"))
assert(send_count() == pending_count, "an ordinary write sent a draft")
vim.cmd("hide")
pcall(vim.cmd, "wall")
assert(send_count() == pending_count, "wall retried a hidden draft")
assert(vim.api.nvim_buf_is_valid(pending_buf) and vim.fn.buflisted(pending_buf) == 1)
vim.cmd.buffer(pending_buf)
assert(vim.api.nvim_buf_get_lines(0, 0, -1, false)[1] == "未发送草稿")
assert(send_count() == pending_count)
vim.cmd("bwipeout!")

-- 块选到行尾时，中间长行应完整保留。
vim.cmd.enew()
vim.api.nvim_buf_set_lines(0, 0, -1, false, { "ab", "abcdefghij", "abc" })
vim.keymap.set("x", "<F6>", function() perch.ask(true) end)
vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("gg0<C-v>jj$<F6>", true, false, true), "xt", false)
draft = vim.api.nvim_buf_get_lines(0, 0, -1, false)
assert(draft[5] == "ab" and draft[6] == "abcdefghij" and draft[7] == "abc", vim.inspect(draft))
vim.cmd.stopinsert()
vim.cmd("bwipeout!")

-- 排除末端列时，行号反映实际选区，而不是光标所在行。
vim.o.selection = "exclusive"
vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("gg0vj0<F6>", true, false, true), "xt", false)
draft = vim.api.nvim_buf_get_lines(0, 0, -1, false)
assert(draft[3]:find(":1%-1"), vim.inspect(draft))
assert(draft[5] == "ab" and draft[6] == "```", vim.inspect(draft))
vim.cmd.stopinsert()
vim.cmd("bwipeout!")
vim.o.selection = "inclusive"

-- 只剩 help 窗口时关闭草稿不应让 Neovim 退出。
vim.cmd("help help")
vim.cmd("only")
local help_buf = vim.api.nvim_get_current_buf()
perch.ask(false)
edit_message({ "help 窗口测试" })
typed("wq")
assert(vim.api.nvim_get_current_buf() == help_buf and vim.bo.buftype == "help")
print("ok - Perch binding, visual selection, drafts and delivery")
