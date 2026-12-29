-- The review pane: shows pending changes in the real files and asks pi to settle them. See docs/protocol.md.
-- pi runs this with dofile() in the Neovim it starts, and only there, so the keys exist in the review pane only.

local M = {}
local api, uv = vim.api, vim.uv
local ns = api.nvim_create_namespace("pnut_review")
local group = api.nvim_create_augroup("pnut_review", {})
local ORPHAN_MS = 60000
local REVERTED = "Reverted in buffer; save to resolve on disk."
local ALONE = "pi is not connected. If it is reloading, try again in a moment."
local STALE = "The file changed since it was shown, so nothing was done. Look again."

---@type { path: string, label: string, changes: integer }[]
M.files = {}
-- Per buffer: path, disk (the content the buffer is based on), and what is drawn: token, changes, tick.
M.bufs = {}
-- What the file of a buffer that is not reviewed yet contained when Neovim last read or wrote it. If the buffer has
-- unsaved changes by the time its review starts, nothing else can tell those from an edit of the agent.
local baselines = {}
local BASELINE_MAX = 10 * 1024 * 1024
-- Buffers that can't be shown, because they have unsaved changes and no baseline: the path of their file.
local blocked = {}

local function notify(message, level)
  vim.notify(message, vim.log.levels[level or "INFO"], { title = "Review" })
end

-- ---- Text -----------------------------------------------------------------------------------------------------

--- The buffer as it would be written, without the newline that 'fixendofline' adds.
local function serialize(buf)
  local bo = vim.bo[buf]
  local eol = ({ dos = "\r\n", mac = "\r" })[bo.fileformat] or "\n"
  local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
  local bom = bo.bomb and "\239\187\191" or ""
  -- An empty file and a file with one empty line look the same, except for their size.
  if #lines == 1 and lines[1] == "" and api.nvim_buf_call(buf, function() return vim.fn.line2byte(2) end) < 0 then return bom end
  return bom .. table.concat(lines, eol) .. (bo.endofline and eol or "")
end

--- Differences as half-open ranges: lines [a, b) of x became [c, d) of y.
local function hunks(x, y)
  -- No lines is not the same as one empty line.
  local join = function(lines) return #lines == 0 and "" or table.concat(lines, "\n") .. "\n" end
  local out = {}
  for _, h in ipairs(vim.text.diff(join(x), join(y), { result_type = "indices" })) do
    local a, n, c, m = unpack(h)
    if n == 0 then a = a + 1 end
    if m == 0 then c = c + 1 end
    out[#out + 1] = { a - 1, a - 1 + n, c - 1, c - 1 + m }
  end
  return out
end

--- Lines with their newlines, so that a missing one at the end is a difference like any other.
local function pieces(text)
  local out = {}
  for line in text:gmatch("[^\n]*\n?") do
    if line ~= "" then out[#out + 1] = line end
  end
  return out
end

--- The same lines for a comparison, which adds the newlines itself.
local function plain(lines)
  return vim.tbl_map(function(line) return line:sub(-1) == "\n" and line:sub(1, -2) or line .. "\1" end, lines)
end

--- Only a uniform line ending can be translated without guessing.
local function ending(text)
  if not text:find("\n", 1, true) then return end
  if not text:find("\r\n", 1, true) then return "\n" end
  if text:sub(1, 1) ~= "\n" and not text:find("[^\r]\n") then return "\r\n" end
end

--- Three-way merge. Where both sides changed the same lines, mine wins; the second result says whether that happened.
function M.merge(base, mine, theirs)
  -- A file-wide conversion by the agent is not a conflict on every line of the user's draft.
  local from, to = ending(base), ending(theirs)
  if from and to and from ~= to and ending(mine) == from then
    base, mine = base:gsub(from, to), mine:gsub(from, to)
  end
  local b, m, t = pieces(base), pieces(mine), pieces(theirs)
  local items = {}
  for _, h in ipairs(hunks(plain(b), plain(m))) do items[#items + 1] = { h[1], h[2], h, nil } end
  for _, h in ipairs(hunks(plain(b), plain(t))) do items[#items + 1] = { h[1], h[2], nil, h } end
  table.sort(items, function(p, q)
    if p[1] ~= q[1] then return p[1] < q[1] end
    if p[2] ~= q[2] then return p[2] < q[2] end
    return p[3] ~= nil and q[3] == nil
  end)
  local groups = {}
  for _, it in ipairs(items) do
    local g = groups[#groups]
    if not g or not (it[1] < g.to or (it[1] == it[2] and g.from == g.to and it[1] == g.from)) then
      g = { from = it[1], to = it[2], mine = {}, theirs = {} }
      groups[#groups + 1] = g
    end
    g.to = math.max(g.to, it[2])
    table.insert(it[3] and g.mine or g.theirs, it[3] or it[4])
  end
  local out, at, conflict, shift = {}, 0, false, { mine = 0, theirs = 0 }
  local region = function(g, side, lines)
    local from = g.from + shift[side]
    for _, h in ipairs(g[side]) do shift[side] = shift[side] + (h[4] - h[3]) - (h[2] - h[1]) end
    return vim.list_slice(lines, from + 1, g.to + shift[side])
  end
  for _, g in ipairs(groups) do
    vim.list_extend(out, b, at + 1, g.from)
    local ours, other = region(g, "mine", m), region(g, "theirs", t)
    if #g.mine > 0 and #g.theirs > 0 and not vim.deep_equal(ours, other) then conflict = true end
    vim.list_extend(out, #g.mine > 0 and ours or other)
    at = g.to
  end
  vim.list_extend(out, b, at + 1, #b)
  for i = 1, #out - 1 do
    if out[i]:sub(-1) ~= "\n" then out[i] = out[i] .. "\n" end
  end
  return table.concat(out), conflict
end

--- Replace the buffer's text, touching only the lines that differ.
local function set_text(buf, text)
  local eol = ({ dos = "\r\n", mac = "\r" })[vim.bo[buf].fileformat] or "\n"
  -- A merged draft may have mixed endings. A literal LF inside a Neovim line would fail partway through.
  if eol ~= "\n" and text:gsub(eol, ""):find("\n", 1, true) then
    vim.bo[buf].fileformat, eol = "unix", "\n"
  end
  if vim.bo[buf].bomb then text = text:gsub("^\239\187\191", "") end
  local new = vim.split(text, eol, { plain = true })
  local ends = #new > 1 and new[#new] == ""
  if ends then table.remove(new) end
  local list = hunks(api.nvim_buf_get_lines(buf, 0, -1, false), new)
  for i = #list, 1, -1 do
    local a, b, c, d = unpack(list[i])
    api.nvim_buf_set_lines(buf, a, b, false, vim.list_slice(new, c + 1, d))
  end
  if text ~= "" and vim.bo[buf].endofline ~= ends then
    vim.bo[buf].endofline = ends
    vim.bo[buf].modified = true
  end
end

-- ---- Connection -----------------------------------------------------------------------------------------------

local pipe, alone_since, last_id = nil, uv.now(), 0
local waiting = {}

local function request(message, done)
  if not pipe then return notify(ALONE, "WARN") end
  last_id = last_id + 1
  message.id = last_id
  waiting[last_id] = done or function() end
  pipe:write(vim.json.encode(message) .. "\n")
end

--- Whether a buffer has text that is not in its file, whatever its flag says.
local function is_draft(buf)
  if not api.nvim_buf_is_loaded(buf) or vim.bo[buf].buftype ~= "" then return false end
  local st = M.bufs[buf]
  return vim.bo[buf].modified or (st ~= nil and serialize(buf) ~= st.disk)
end

local function unsaved() return vim.iter(api.nvim_list_bufs()):any(is_draft) end

--- The path of a file without links, also if the file itself does not exist.
local function real(name)
  local dir = uv.fs_realpath(vim.fs.dirname(name))
  return uv.fs_realpath(name) or (dir and vim.fs.joinpath(dir, vim.fs.basename(name))) or name
end

--- Whether a buffer has unsaved text of a file.
local function drafted(path)
  for _, buf in ipairs(api.nvim_list_bufs()) do
    local st, name = M.bufs[buf], api.nvim_buf_get_name(buf)
    if name ~= "" and (st and st.path == path or name == path or real(name) == path) and is_draft(buf) then return true end
  end
  return false
end

--- Tell pi which buffers have unsaved text, if that is something new.
local reported
local function report()
  if not pipe then return end
  local files = {}
  for _, buf in ipairs(api.nvim_list_bufs()) do
    if api.nvim_buf_is_loaded(buf) and vim.bo[buf].modified and vim.bo[buf].buftype == "" then
      local st = M.bufs[buf]
      files[#files + 1] = { path = st and st.path or api.nvim_buf_get_name(buf), reverted = st and st.reverted or nil }
    end
  end
  local message = vim.json.encode({ t = "drafts", files = files }) .. "\n"
  if message == reported then return end
  reported = message
  pipe:write(message)
end

local close_help

--- Go to unsaved text, for when nothing is pending.
local function open_draft()
  close_help()
  if vim.fn.mode() ~= "n" then vim.cmd("stopinsert") end
  local bufs = api.nvim_list_bufs()
  table.insert(bufs, 1, api.nvim_get_current_buf())
  for _, buf in ipairs(bufs) do
    if is_draft(buf) then
      if buf ~= api.nvim_get_current_buf() then vim.cmd("buffer " .. buf) end
      return notify("Nothing is pending, but this text is not saved.")
    end
  end
end

local function receive(line)
  local message = vim.json.decode(line, { luanil = { object = true, array = true } })
  if message.id then
    local done = waiting[message.id]
    waiting[message.id] = nil
    if done then done(message) end
  elseif message.t == "state" then
    M.files = message.files
    M.update_hints()
    for _, win in ipairs(api.nvim_list_wins()) do
      local buf = api.nvim_win_get_buf(win)
      if M.bufs[buf] then M.refresh(buf) end
    end
    -- What pi says about these, and the total here, depend on them.
    for buf, st in pairs(M.bufs) do
      if (st.undone or 0) ~= 0 and vim.fn.bufwinid(buf) == -1 then M.refresh(buf) end
    end
    report()
  elseif message.t == "check" then
    local dirty
    if message.path then dirty = drafted(message.path) else dirty = unsaved() end
    if pipe then pipe:write(vim.json.encode({ t = "checked", check = message.check, dirty = dirty }) .. "\n") end
  elseif message.t == "open" and message.draft then
    open_draft()
  elseif message.t == "open" then
    local file = M.files[1]
    for _, it in ipairs(M.files) do
      if it.path == message.path then file = it end
    end
    M.open_file(file, 1)
  elseif message.t == "close" then
    if unsaved() then pipe:write('{"t":"dirty"}\n') else vim.cmd("qa!") end
  end
end

local function connect()
  local new = uv.new_pipe()
  local retry = function()
    if new:is_closing() then return end
    new:close()
    if pipe == new then pipe, alone_since = nil, uv.now() end
    waiting = {}
    for _, st in pairs(M.bufs) do st.acting = false end
    vim.schedule(function()
      -- pi is gone for good, for example because it was killed.
      if uv.now() - alone_since > ORPHAN_MS and not unsaved() then vim.cmd("qa!") end
      vim.defer_fn(connect, 300)
    end)
  end
  new:connect(vim.env.PNUT_REVIEW_SOCKET, function(err)
    if err then return retry() end
    pipe, reported = new, nil
    local rest = ""
    new:read_start(function(failed, data)
      if failed or not data then return retry() end
      rest = rest .. data
      local lines = vim.split(rest, "\n", { plain = true })
      rest = table.remove(lines)
      -- A scheduled message from before a disconnect belongs to the old connection only.
      for _, line in ipairs(lines) do vim.schedule(function() if pipe == new then receive(line) end end) end
    end)
  end)
end

-- ---- Drawing --------------------------------------------------------------------------------------------------

local function virtual(text, width)
  text = text:gsub("\r$", ""):gsub("\t", (" "):rep(vim.bo.tabstop)):gsub("%c", "?")
  return { { text .. (" "):rep(math.max(0, width - vim.fn.strdisplaywidth(text))), "PnutReviewDelete" } }
end

--- The line a change is reached at. A change that only removes lines has none of its own.
local function row_of(buf, change) return math.min(change.start, api.nvim_buf_line_count(buf) - 1) end

--- The lines a reject brings back, as they are drawn above a change. None if it leaves the text as it is.
local function removed(change)
  if change.keeps or change.old == "" then return {} end
  return vim.split((change.old:gsub("\n$", "")), "\n", { plain = true })
end

--- What Undo does (a "reject" for pi), where that is not going back to what was there before the agent.
local function outcome(change, created)
  if not change.mine then return created and ", Undo deletes it" or "" end
  if change.keeps then return " with your edits, Undo leaves this text" end
  if change.old == "" then return " with your edits, Undo restores your version, which has nothing here" end
  return " with your edits, Undo restores your text"
end

--- The same in a few words, for the hint. The label beside the change can be cut off, and this must be seen before it is done.
local function brief(change, created)
  if not change.mine then return created and "deletes file" or nil end
  return change.keeps and "leaves text" or "restores yours"
end

-- The keys of the review in the order of the help, and by the name used here: how they are typed.
local keys, typed = {}, {}

local function nothing_left() notify(("Nothing left to review. %s goes back to the chat."):format(typed.chat)) end

--- Where a buffer is in the review: its file, the changes in the files before it, and the changes in all files.
local function progress(buf)
  local st, file, before, total = M.bufs[buf], nil, 0, 0
  -- Unsaved changes may have undone some of what pi counts.
  local undone = {}
  for _, it in pairs(M.bufs) do undone[it.path] = it.undone end
  for i, it in ipairs(M.files) do
    local same = it.path == st.path
    if same then file, before = i, total end
    total = total + (same and st.token and #st.changes or math.max(0, it.changes - (undone[it.path] or 0)))
  end
  return file, before, total
end

--- The longest text that fits: progress and the main keys. `index` is the change in the buffer, if there is one.
local function hint(buf, index, width)
  local file, before, total = progress(buf)
  local help = typed.help .. " help"
  local options
  if M.bufs[buf].reverted then
    options = { { REVERTED, help }, { REVERTED }, { "Reverted in buffer · :w to save" }, { "Unsaved · :w" }, { "Unsaved" } }
  elseif total == 0 then
    local chat = typed.chat .. " chat"
    options = { { "Nothing pending", chat, help }, { "Nothing pending", chat }, { "Nothing pending" }, { typed.chat } }
  else
    local here = file and index
    local count = here and ("%d/%d"):format(before + index, total) or ("%d pending"):format(total)
    local place = here and "Change " .. count or count
    local files = file and ("file %d/%d"):format(file, #M.files) or ("%d file%s"):format(#M.files, #M.files == 1 and "" or "s")
    local main = here and { place, files, typed.keep .. " keep", typed.undo .. " undo", help } or { place, files, typed.next .. " next", help }
    options = { main, { place, files, help }, { place, help }, { count, help }, { count, typed.help }, { typed.help } }
    local change = here and M.bufs[buf].changes[index]
    local does = change and brief(change, M.bufs[buf].created)
    if does then
      -- Where Undo does something else than going back, that matters more than the rest.
      main[4] = main[4] .. " " .. does
      local undo = "Undo " .. does
      options = { main, { place, main[3], main[4], help }, { place, main[4], help }, { count, undo, help }, { count, undo }, { undo } }
    end
  end
  for _, parts in ipairs(options) do
    local text = " " .. table.concat(parts, " · ")
    if vim.fn.strdisplaywidth(text) <= width then return text end
  end
  return ""
end

local function draw(buf)
  local st = M.bufs[buf]
  local _, before, total = progress(buf)
  api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  for i, change in ipairs(st.changes) do
    local row = row_of(buf, change)
    for line = change.start, change.start + change.count - 1 do
      if line < api.nvim_buf_line_count(buf) then
        api.nvim_buf_set_extmark(buf, ns, line, 0, { line_hl_group = "PnutReviewAdd", priority = 90 })
      end
    end
    local label = (" %d/%d%s%s"):format(before + i, total, st.created and " new file" or "", outcome(change, st.created))
    local lines = vim.tbl_map(function(text) return virtual(text, vim.o.columns) end, removed(change))
    if st.hint_width then lines[#lines + 1] = { { hint(buf, i, st.hint_width), "PnutReviewBar" } } end
    api.nvim_buf_set_extmark(buf, ns, row, 0, {
      virt_lines = #lines > 0 and lines or nil,
      -- After the last line of the file there is no line to be above of.
      virt_lines_above = change.start == row,
      virt_text = { { label, "PnutReviewLabel" } },
      virt_text_pos = change.count > 0 and "eol" or "right_align",
    })
  end
  M.update_hints()
end

--- The change under the cursor of a window, by default the current one.
local function current(buf, win)
  local st = M.bufs[buf]
  local line = api.nvim_win_get_cursor(win or 0)[1] - 1
  for i, change in ipairs(st and st.changes or {}) do
    local row = row_of(buf, change)
    if line == row or (line >= change.start and line < change.start + change.count) then return i end
  end
end

local function go(buf, index)
  local change = M.bufs[buf].changes[index]
  if not change then return end
  local row = row_of(buf, change)
  vim.cmd("normal! m'")
  api.nvim_win_set_cursor(0, { row + 1, 0 })
  vim.cmd("normal! zvzz")
  -- Removed lines above the first line of the window are only visible as filler.
  local count = #removed(change) + (M.bufs[buf].hint_width and 1 or 0)
  if count > 0 and (row == 0 or vim.fn.line("w0") == row + 1) then
    vim.fn.winrestview({ topline = row + 1, topfill = math.min(count, api.nvim_win_get_height(0) - 1) })
  end
end

-- The hint is in the 'winbar' of windows that show a reviewed file. This is how such a value is told from the user's.
local BAR = "%#PnutReviewBar#"

--- Show the hint everywhere as it should be now. A winbar of the user's stays: then the hint is above each change instead.
local function show_hints()
  local widths = {}
  for _, win in ipairs(api.nvim_list_wins()) do
    local buf = api.nvim_win_get_buf(win)
    local old = api.nvim_get_option_value("winbar", { win = win })
    local ours = vim.startswith(old, BAR)
    local new = ""
    if M.bufs[buf] and api.nvim_win_get_config(win).relative == "" then
      local width = api.nvim_win_get_width(win)
      if vim.go.winbar ~= "" or (old ~= "" and not ours) then
        width = width - vim.fn.getwininfo(win)[1].textoff
        widths[buf] = math.min(widths[buf] or width, width)
      elseif ours or api.nvim_win_get_height(win) > 2 then
        new = BAR .. hint(buf, current(buf, win), width):gsub("%%", "%%%%")
      end
    end
    if new ~= old and (new ~= "" or ours) then api.nvim_set_option_value("winbar", new, { win = win, scope = "local" }) end
  end
  for buf, st in pairs(M.bufs) do
    if st.hint_width ~= widths[buf] then
      st.hint_width = widths[buf]
      -- If the buffer has changed since, it is about to be drawn anyway.
      if st.token and api.nvim_buf_is_loaded(buf) and api.nvim_buf_get_changedtick(buf) == st.tick then draw(buf) end
    end
  end
end

local hints_due = false
--- The same, soon and once for whatever happens until then.
function M.update_hints()
  if hints_due then return end
  hints_due = true
  vim.schedule(function()
    hints_due = false
    show_hints()
  end)
end

-- ---- Help -----------------------------------------------------------------------------------------------------

local help

--- Returns true if it was open.
close_help = function()
  local it = help
  help = nil
  if not it or not api.nvim_win_is_valid(it.win) then return false end
  local inside = api.nvim_get_current_win() == it.win
  api.nvim_win_close(it.win, true)
  if inside and api.nvim_win_is_valid(it.from) then api.nvim_set_current_win(it.from) end
  return true
end

--- Fit the help into the screen as it is now.
local function place_help()
  if not help or not api.nvim_win_is_valid(help.win) then return end
  local columns, rows = vim.o.columns - 2, vim.o.lines - vim.o.cmdheight - 2
  local width = math.max(1, math.min(help.width, columns))
  local at = { relative = "editor", row = 0, col = math.max(0, math.floor((columns - width) / 2)), width = width, height = 1 }
  api.nvim_win_set_config(help.win, at)
  local wanted = api.nvim_win_text_height(help.win, {}).all
  at.height = math.max(1, math.min(wanted, rows))
  at.row = math.max(0, math.floor((rows - at.height) / 2))
  at.footer = wanted > rows and width > 20 and " q close · j/k more " or " q close "
  api.nvim_win_set_config(help.win, at)
end

function M.help()
  local rows = vim.list_extend({}, keys)
  rows[#rows + 1] = { "Undo", "puts back what was there before the agent, and deletes a new file. Where you had edited the agent's change, it leaves or restores your text: the line at the top says which." }
  rows[#rows + 1] = { "u", "Neovim's undo, for your own typing. After an Undo in a file that is still there, it brings the agent's text back." }
  local indent = 0
  for _, row in ipairs(rows) do indent = math.max(indent, vim.fn.strdisplaywidth(row[1]) + 2) end
  -- No line break inside a key.
  local lines = vim.tbl_map(function(row) return " " .. row[1]:gsub(" ", "\194\160") .. (" "):rep(indent - vim.fn.strdisplaywidth(row[1])) .. row[2] end, rows)
  local buf = api.nvim_create_buf(false, true)
  api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modifiable = false
  vim.bo[buf].bufhidden = "wipe"
  local from = api.nvim_get_current_win()
  local win = api.nvim_open_win(buf, true, { relative = "editor", row = 0, col = 0, width = 1, height = 1, style = "minimal", border = "rounded", title = " Review " })
  for name, value in pairs({ wrap = true, linebreak = true, breakindent = true, breakindentopt = "min:12,shift:" .. indent, scrolloff = 0, winfixbuf = true }) do
    api.nvim_set_option_value(name, value, { win = win, scope = "local" })
  end
  help = { win = win, from = from, width = 64 }
  place_help()
  for _, lhs in ipairs({ "q", "<Esc>" }) do vim.keymap.set("n", lhs, close_help, { buffer = buf, nowait = true, desc = "Close" }) end
  api.nvim_create_autocmd("WinLeave", { group = group, buffer = buf, callback = function()
    vim.schedule(function()
      if help and help.win == win and api.nvim_get_current_win() ~= win then close_help() end
    end)
  end })
end

-- ---- Keeping up with the file ---------------------------------------------------------------------------------

--- The file changed on disk: load it, and put unsaved changes back on top. Returns true if that worked.
--- `undoable` is for what the user did here. Otherwise undo stops at this point: it must not take back an edit of the
--- agent, only the unsaved changes that were put back.
local function sync(buf, disk, undoable)
  local st = M.bufs[buf]
  local win = vim.fn.bufwinid(buf)
  if win == -1 then return false end
  local mine, base = serialize(buf), st.disk
  if mine ~= base and not vim.bo[buf].modifiable then
    notify("Can't merge unsaved changes in a nonmodifiable buffer. Make it modifiable and reopen review.", "WARN")
    return false
  end
  local before = api.nvim_buf_get_lines(buf, 0, -1, false)
  local view = api.nvim_win_call(win, vim.fn.winsaveview)
  local undoreload = vim.o.undoreload
  if not undoable then vim.o.undoreload = 0 end
  st.syncing = true
  local ok, err = pcall(api.nvim_win_call, win, function() vim.cmd("silent keepalt keepjumps edit!") end)
  st.syncing = false
  vim.o.undoreload = undoreload
  local loaded = serialize(buf)
  if not ok and loaded == mine then
    notify(("Could not reload %s: %s"):format(st.path, err), "ERROR")
    return false
  end
  st.disk = loaded
  if mine ~= base and mine ~= loaded then
    local merged, conflict = M.merge(base, mine, loaded)
    if merged ~= loaded then
      -- Its own undo step.
      vim.bo[buf].undolevels = vim.bo[buf].undolevels
      -- The reload can make the buffer nonmodifiable again (a modeline, an autocmd). The user had made it modifiable.
      vim.bo[buf].modifiable = true
      set_text(buf, merged)
    end
    if conflict then
      notify("The file changed on disk where you have unsaved changes. The buffer keeps your text; saving it replaces what is on disk there.", "WARN")
    end
  end
  -- Keep the cursor on the same text.
  local line = view.lnum - 1
  for _, h in ipairs(hunks(before, api.nvim_buf_get_lines(buf, 0, -1, false))) do
    if h[2] <= view.lnum - 1 then
      line = line + (h[4] - h[3]) - (h[2] - h[1])
    elseif h[1] <= view.lnum - 1 then
      line = math.min(line, h[4] - 1)
    end
  end
  view.topline = math.max(1, view.topline + line + 1 - view.lnum)
  view.lnum = math.max(1, math.min(line + 1, api.nvim_buf_line_count(buf)))
  api.nvim_win_call(win, function() vim.fn.winrestview(view) end)
  -- Read in another encoding, for example. Or the file changed once more: then the next round gets it.
  st.differs = loaded == disk and 0 or (st.differs or 0) + 1
  if st.differs < 5 then return true end
  notify(("Neovim does not read %s as it is on disk, so it can't be reviewed here."):format(st.path), "ERROR")
end

-- The mappings of the review, for the files it shows.
local mappings = {}

--- In a reviewed file the keys do what the hint says, whatever the config maps them to later or for its language server.
local function bind(buf)
  if not M.bufs[buf] or not api.nvim_buf_is_valid(buf) then return end
  for _, it in ipairs(mappings) do vim.keymap.set("n", it.lhs, it.run, { buffer = buf, desc = it.desc }) end
end

local function forget(buf)
  if not M.bufs[buf] then return end
  M.bufs[buf] = nil
  if api.nvim_buf_is_valid(buf) then
    for _, it in ipairs(mappings) do pcall(vim.keymap.del, "n", it.lhs, { buffer = buf }) end
    api.nvim_buf_clear_namespace(buf, ns, 0, -1)
    api.nvim_clear_autocmds({ group = group, buffer = buf })
  end
end

--- The file is gone from disk. Close its buffer, unless that would lose something.
local function gone(buf)
  local st = M.bufs[buf]
  if serialize(buf) ~= st.disk then
    st.token, st.changes = nil, {}
    api.nvim_buf_clear_namespace(buf, ns, 0, -1)
    return notify(("%s was deleted. Your unsaved changes are still in the buffer."):format(st.path), "WARN")
  end
  forget(buf)
  for _, win in ipairs(vim.fn.win_findbuf(buf)) do
    api.nvim_win_call(win, function() vim.cmd("enew") end)
  end
  api.nvim_buf_delete(buf, { force = true })
end

--- Ask pi what is pending in the buffer as it is now, and draw it.
function M.refresh(buf, done)
  local st = M.bufs[buf]
  if not st or st.acting or not pipe or not api.nvim_buf_is_loaded(buf) then return end
  st.round = (st.round or 0) + 1
  local round, tick, text = st.round, api.nvim_buf_get_changedtick(buf), serialize(buf)
  st.done = done or st.done
  request({ t = "view", path = st.path, disk = vim.fn.sha256(st.disk), text = text ~= st.disk and text or nil }, function(reply)
    if M.bufs[buf] ~= st or st.round ~= round then return end
    if not api.nvim_buf_is_loaded(buf) then return end
    if reply.error then return notify(("%s: %s"):format(st.path, reply.error), "ERROR") end
    if reply.missing then return gone(buf) end
    if reply.disk then
      st.reverted, st.undone = false, 0
      report()
      if sync(buf, reply.disk) then M.refresh(buf) end
      return
    end
    if api.nvim_buf_get_changedtick(buf) ~= tick then return M.refresh(buf) end
    st.token, st.changes, st.created, st.tick, st.text = reply.token, reply.changes, reply.created, tick, text
    local before = st.reverted
    st.undone = (reply.onDisk or #reply.changes) - #reply.changes
    st.reverted = text ~= st.disk and #reply.changes == 0 and st.undone > 0
    draw(buf)
    report()
    local callback = st.done
    st.done = nil
    if callback then callback() elseif st.reverted and not before then notify(REVERTED, "WARN") end
  end)
end

--- Remember what is in a buffer as its baseline, if that is what is in its file.
local function remember(buf, event, file)
  if M.bufs[buf] or not api.nvim_buf_is_loaded(buf) or vim.bo[buf].buftype ~= "" then return end
  -- Writing a copy, or an event that a plugin repeats, does not make unsaved changes the baseline.
  if vim.bo[buf].modified then return end
  local name = api.nvim_buf_get_name(buf)
  if name == "" or (event == "BufWritePost" and file ~= name) then return end
  if api.nvim_buf_get_offset(buf, api.nvim_buf_line_count(buf)) > BASELINE_MAX then
    baselines[buf] = nil
    return
  end
  local text = serialize(buf)
  if text == baselines[buf] then return end
  if event == "BufModifiedSet" then
    -- Saved without events, or only marked as unmodified: the file tells.
    local handle = io.open(name, "rb")
    local disk = handle and handle:read("*a")
    if handle then handle:close() end
    if disk ~= text then return end
  end
  baselines[buf] = text
end

--- Start the review of a buffer. Returns false if its unsaved changes can't be told from edits of the agent.
local function watch(buf, path)
  -- Neovim itself counts an unmodified buffer as equal to its file.
  local disk = vim.bo[buf].modified and baselines[buf] or not vim.bo[buf].modified and serialize(buf)
  if not disk then
    blocked[buf] = path
    return false
  end
  M.bufs[buf] = { path = path, disk = disk, changes = {} }
  baselines[buf], blocked[buf] = nil, nil
  -- Every reload goes through sync().
  vim.bo[buf].autoread = false
  local timer = uv.new_timer()
  local on = function(events, callback) api.nvim_create_autocmd(events, { group = group, buffer = buf, callback = callback }) end
  on({ "TextChanged", "TextChangedI", "TextChangedP" }, function()
    timer:start(80, 0, vim.schedule_wrap(function() M.refresh(buf) end))
  end)
  on({ "BufReadPost", "BufWritePost" }, function()
    -- Still modified after writing a copy, for example.
    if not vim.bo[buf].modified then M.bufs[buf].disk = serialize(buf) end
    if not M.bufs[buf].syncing then M.refresh(buf) end
  end)
  on("BufEnter", function() M.refresh(buf) end)
  -- Instead of Neovim's question: a refresh keeps the unsaved changes.
  on("FileChangedShell", function()
    vim.v.fcs_choice = ""
    vim.schedule(function() M.refresh(buf) end)
  end)
  on({ "BufDelete", "BufWipeout" }, function() forget(buf) end)
  -- Another file from now on, by :saveas for example. Its text must not go to the old one.
  on("BufFilePost", function()
    if real(api.nvim_buf_get_name(buf)) == path then return end
    forget(buf)
    M.update_hints()
  end)
  -- Whatever these make the config do comes first. A reload by sync() triggers most of them again.
  on({ "BufReadPost", "FileType", "BufEnter", "LspAttach" }, vim.schedule_wrap(function() bind(buf) end))
  bind(buf)
  return true
end

--- The loaded buffer of a file, also if it was opened through a link.
local function loaded_buffer(path)
  local linked
  for _, buf in ipairs(api.nvim_list_bufs()) do
    local name = api.nvim_buf_is_loaded(buf) and vim.bo[buf].buftype == "" and api.nvim_buf_get_name(buf) or ""
    if name == path then return buf end
    if name ~= "" and uv.fs_realpath(name) == path then linked = linked or buf end
  end
  return linked
end

--- Go to the buffer of a file. If it is loaded it is not read again: the review does that, and keeps unsaved changes.
local function enter(path)
  local buf = loaded_buffer(path)
  if not buf then return vim.cmd("edit " .. vim.fn.fnameescape(path)) end
  if buf == api.nvim_get_current_buf() then return end
  -- Neovim would ask here what to do about the changed file, before the review can take care of it.
  local quiet = not M.bufs[buf] and api.nvim_create_autocmd("FileChangedShell", { group = group, buffer = buf, callback = function() vim.v.fcs_choice = "" end })
  local ok, err = pcall(vim.cmd, "buffer " .. buf)
  if quiet then api.nvim_del_autocmd(quiet) end
  if not ok then error(err, 0) end
end

local function explain(path)
  notify(
    ("%s has unsaved changes from before its review, and what they are based on is not known. Nothing was changed. To review the file, keep a copy with :w <other file>, load the file with :e!, and open the review again."):format(path),
    "WARN"
  )
end

--- Show a file at one of its changes; a negative index counts from the end.
function M.open_file(file, index)
  if not file then return nothing_left() end
  if vim.fn.mode() ~= "n" then vim.cmd("stopinsert") end
  -- Or the file would open in its window.
  close_help()
  enter(file.path)
  local buf = api.nvim_get_current_buf()
  if not M.bufs[buf] and not watch(buf, file.path) then return explain(file.path) end
  -- Before the change is brought into view, because it may take a line.
  show_hints()
  M.refresh(buf, function()
    if api.nvim_get_current_buf() ~= buf then return end
    local count = #M.bufs[buf].changes
    if M.bufs[buf].reverted then notify(REVERTED, "WARN") end
    go(buf, index < 0 and count + 1 + index or math.min(index, count))
  end)
end

-- ---- Actions --------------------------------------------------------------------------------------------------

local function file_index(path)
  for i, file in ipairs(M.files) do
    if file.path == path then return i end
  end
end

--- Next (1) or previous (-1) change, across files.
function M.move(step)
  local buf = api.nvim_get_current_buf()
  local st = M.bufs[buf]
  local line = api.nvim_win_get_cursor(0)[1] - 1
  local list = st and st.changes or {}
  for n = 1, #list do
    local i = step > 0 and n or #list + 1 - n
    local row = row_of(buf, list[i])
    local inside = current(buf) == i
    if not inside and ((step > 0 and row > line) or (step < 0 and row < line)) then return go(buf, i) end
  end
  if #M.files == 0 then return nothing_left() end
  local at = file_index(st and st.path or blocked[buf]) or (step > 0 and 0 or 1)
  M.open_file(M.files[(at - 1 + step) % #M.files + 1], step > 0 and 1 or -1)
end

local comment_draft = ""

function M.act(action, scope, comment, shown)
  local buf = api.nvim_get_current_buf()
  local st = M.bufs[buf]
  if not st and blocked[buf] then return explain(blocked[buf]) end
  if st and st.reverted then return notify(REVERTED, "WARN") end
  if not st or #st.changes == 0 then return notify("No pending change in this file.", "WARN") end
  if st.acting then return end
  if not pipe then return notify(ALONE, "WARN") end
  shown = shown or { token = st.token, change = current(buf) }
  if scope == "change" and not shown.change then return notify("No change under the cursor. ]r goes to the next one.", "WARN") end
  if st.token ~= shown.token or api.nvim_buf_get_changedtick(buf) ~= st.tick then
    M.refresh(buf)
    return notify(STALE, "WARN")
  end
  local text, order = st.text, file_index(st.path) or 1
  local index = scope == "change" and shown.change or 1
  st.acting = true
  request({
    t = "act",
    path = st.path,
    token = st.token,
    action = action,
    scope = scope,
    change = index - 1,
    text = text ~= st.disk and text or nil,
    comment = comment,
  }, function(reply)
    st.acting = false
    if reply.error then return notify("Nothing was done: " .. reply.error, "ERROR") end
    if reply.stale then
      M.refresh(buf)
      return notify(STALE, "WARN")
    end
    comment_draft = ""
    if reply.kept then notify("You had edited this change, so your text was kept. Lines of the agent around it may remain.", "WARN") end
    local advance = function()
      if M.bufs[buf] and M.bufs[buf].changes[index] then return go(buf, index) end
      -- This file's later changes are done: the next file, then what was skipped here.
      local same = file_index(st.path)
      local next_file = M.files[same and same % #M.files + 1 or order] or M.files[1]
      M.open_file(next_file, 1)
    end
    if M.bufs[buf] ~= st then return advance() end
    if reply.missing then
      -- The text that was sent is what pi deleted.
      st.disk = text
      gone(buf)
      return advance()
    end
    -- pi has written the unsaved text too. Anything typed since then is merged on top.
    local dirty = text ~= st.disk
    st.disk = text
    if dirty or reply.disk ~= text then sync(buf, reply.disk, true) end
    M.refresh(buf, advance)
  end)
end

function M.comment()
  local buf = api.nvim_get_current_buf()
  local st = M.bufs[buf]
  local shown = st and { token = st.token, change = current(buf) }
  if not shown or not shown.change then return M.act("reject", "change") end
  vim.ui.input({ prompt = "Why undo this change? ", default = comment_draft }, function(comment)
    if not comment then return end
    comment_draft = comment
    M.act("reject", "change", vim.trim(comment) ~= "" and comment or nil, shown)
  end)
end

function M.list()
  if #M.files == 0 then return nothing_left() end
  vim.ui.select(M.files, {
    prompt = "Pending files",
    format_item = function(file) return ("%s (%d)"):format(file.label, file.changes) end,
  }, function(file)
    if file then M.open_file(file, 1) end
  end)
end

-- ---- Setup ----------------------------------------------------------------------------------------------------

local function highlights()
  api.nvim_set_hl(0, "PnutReviewAdd", { link = "DiffAdd", default = true })
  api.nvim_set_hl(0, "PnutReviewDelete", { link = "DiffDelete", default = true })
  api.nvim_set_hl(0, "PnutReviewLabel", { link = "Comment", default = true })
  api.nvim_set_hl(0, "PnutReviewBar", { link = "PnutReviewLabel", default = true })
end

highlights()
api.nvim_create_autocmd("ColorScheme", { group = group, callback = highlights })
api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "BufEnter", "BufWinEnter", "WinEnter", "WinNew", "WinResized" }, { group = group, callback = M.update_hints })
api.nvim_create_autocmd("VimResized", { group = group, callback = place_help })

api.nvim_create_autocmd({ "BufReadPost", "BufNewFile", "BufWritePost", "BufModifiedSet" }, {
  group = group,
  callback = function(ev) remember(ev.buf, ev.event, ev.match) end,
})
-- Read again, or another file from now on.
api.nvim_create_autocmd({ "BufUnload", "BufFilePost" }, {
  group = group,
  callback = function(ev) baselines[ev.buf], blocked[ev.buf] = nil, nil end,
})
-- Afterwards, because an unloaded buffer still counts as loaded until then.
api.nvim_create_autocmd({ "BufModifiedSet", "BufUnload" }, { group = group, callback = vim.schedule_wrap(report) })
-- What the user's config has opened already.
for _, buf in ipairs(api.nvim_list_bufs()) do remember(buf) end

--- Map a key and add it to the help, as it is really typed: with the user's leader. `name` is for the texts above.
--- In the help, a key closes that first. One that settles something does no more than that: the help was in front of it.
local function map(name, lhs, desc, callback, settles)
  local run = function()
    if not (close_help() and settles) then callback() end
  end
  vim.keymap.set("n", lhs, run, { desc = desc })
  mappings[#mappings + 1] = { lhs = lhs, run = run, desc = desc }
  local key = vim.fn.keytrans(vim.fn.maparg(lhs, "n", false, true).lhsraw)
  key = key:gsub("^<Space>", "Space "):gsub("<lt>", "<"):gsub("<Bar>", "|"):gsub("<Bslash>", "\\")
  typed[name] = key
  keys[#keys + 1] = { key, desc }
end
map("keep", "<leader>ra", "Keep change", function() M.act("accept", "change") end, true)
map("undo", "<leader>rr", "Undo change", function() M.act("reject", "change") end, true)
map("comment", "<leader>rc", "Undo with a comment", M.comment, true)
map("keep_file", "<leader>rA", "Keep file", function() M.act("accept", "file") end, true)
map("undo_file", "<leader>rR", "Undo file", function() M.act("reject", "file") end, true)
map("next", "]r", "Next change", function() M.move(1) end)
map("previous", "[r", "Previous change", function() M.move(-1) end)
map("list", "<leader>rl", "List pending files", M.list)
map("chat", "<leader>rq", "Back to the chat", function() request({ t = "hide" }) end)
map("help", "<leader>r?", "Help", M.help, true)
pcall(function() require("which-key").add({ { "<leader>r", group = "review" } }) end)

connect()
return M
