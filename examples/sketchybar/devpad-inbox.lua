-- devpad inbox widget for sketchybar — published example (devpad-inbox task 3.3, AD-15).
--
-- JSON shape — `devpad inbox status --json` (a published, stable contract; extra
-- keys such as version/machine/counts/services are ignored here):
--
--   {
--     total      = <int>,   -- all open inbox items
--     needs_you  = <int>,   -- items waiting on a human: tasks, deploy approvals,
--                           -- sign-offs, blocking comments and scan reviews
--                           -- (kind "review"; repo may be absent)
--     by_project = { slug = <int>, ... },
--     items = {
--       { key = "...", kind = "...", title = "...", repo = "owner/name", number = <int> },
--     },
--   }
--
-- The widget polls the CLI (there is no push channel). A missing binary or a
-- parse failure is treated as zero items, never a Lua error. Everything
-- user-specific (colors, glyphs, poll interval, paths) lives at the top.

local INBOX_CMD <const> = "devpad inbox status --json 2>/dev/null"
local UPDATE_FREQ <const> = 60 -- seconds; one cheap subprocess per tick
local MAX_POPUP_ROWS <const> = 10

local COLORS <const> = {
  attention = "0xffed6a5e", -- needs-you red
  ok = "0xffa6d189",        -- green when there is traffic but nothing needs you
  idle = "0xff6c7093",      -- grey: empty inbox / unknown state
  row = "0xff24283b",       -- popup row fill
  text = "0xffc0caf5",
}

local ICON <const> = "✉"

local inbox = sbar.add("item", "devpad.inbox", {
  position = "right",
  icon = {
    string = ICON,
    color = COLORS.idle,
    padding_right = 4,
  },
  label = {
    string = "",
    color = COLORS.idle,
    drawing = false,
  },
  background = { drawing = false },
  update_freq = UPDATE_FREQ,
  popup = { align = "right" },
})

local popup_rows = {}

local function clear_popup()
  for _, name in ipairs(popup_rows) do
    sbar.remove(name)
  end
  popup_rows = {}
end

local function apply_popup(items)
  clear_popup()
  if #items == 0 then return end

  sbar.add("item", inbox.name .. ".popup.heading", {
    position = "popup." .. inbox.name,
    icon = { string = ICON, color = COLORS.text },
    label = { string = "devpad inbox", color = COLORS.text },
    background = { color = COLORS.row },
  })
  table.insert(popup_rows, inbox.name .. ".popup.heading")

  for i, item in ipairs(items) do
    if i > MAX_POPUP_ROWS then break end
    local ref = item.repo or (item.kind == "review" and "waiting" or "—")
    if item.number then ref = ref .. "#" .. item.number end
    local row = sbar.add("item", inbox.name .. ".popup." .. i, {
      position = "popup." .. inbox.name,
      icon = { string = ref, color = COLORS.text },
      label = { string = item.title or "", color = COLORS.text },
      background = { color = COLORS.row },
    })
    table.insert(popup_rows, row.name)
  end
end

local function apply_counts(counts)
  local total = tonumber(counts.total) or 0
  local needs_you = tonumber(counts.needs_you) or 0
  if total == 0 then
    inbox:set({ label = { drawing = false }, icon = { color = COLORS.idle } })
    return
  end
  local color = needs_you > 0 and COLORS.attention or COLORS.ok
  inbox:set({
    label = { string = tostring(total), drawing = true, color = color },
    icon = { color = color },
  })
end

local function update()
  sbar.exec(INBOX_CMD, function(out)
    if type(out) ~= "table" then
      clear_popup()
      inbox:set({ label = { drawing = false }, icon = { color = COLORS.idle } })
      return
    end
    apply_counts(out)
    apply_popup(type(out.items) == "table" and out.items or {})
  end)
end

inbox:subscribe("routine", update)
inbox:subscribe("forced", update)

inbox:subscribe("mouse.clicked", function(_)
  inbox:set({ popup = { drawing = "toggle" } })
end)
