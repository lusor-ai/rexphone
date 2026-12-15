local M = {}

local APPDIR = "@APPDIR@"
if APPDIR == "@APPDIR@" then
  APPDIR = (os.getenv("HOME") or "") .. "/Applications"
end
local APP = APPDIR .. "/RexPhone.app"
local CLI = APP .. "/Contents/Resources/rexphone"

local defaults = {
  key = "shift+cmd+p",
  split = "right",
  ratio = 0.35,
  reuse = false,
}

local placement = {
  right = true,
  left = true,
  below = true,
  above = true,
}

local link_names = {
  usb = "USB",
  wifi = "Wi-Fi",
  emulator = "Emulator",
  tunnel = "Tunnel",
  simulator = "Simulator",
  cloud = "Lusor Cloud Phone",
  paired = "Paired phone",
}

local function exec_cli(subargs, timeout)
  local cmd = { CLI }
  for _, a in ipairs(subargs) do
    table.insert(cmd, a)
  end
  local res, err = rex.exec(cmd, { timeout = timeout or 15 })
  if res == nil then
    local fallback = { "rexphone" }
    for _, a in ipairs(subargs) do
      table.insert(fallback, a)
    end
    res, err = rex.exec(fallback, { timeout = timeout or 15 })
  end
  return res, err
end

local function open_via_cli(ctx, opts, args, as_tab)
  local cmd = { "open" }
  if args.url and args.url ~= "" then
    table.insert(cmd, "--url")
    table.insert(cmd, args.url)
  elseif args.wda_url and args.wda_url ~= "" then
    table.insert(cmd, "--wda-url")
    table.insert(cmd, args.wda_url)
  elseif args.device and args.device ~= "" then
    table.insert(cmd, "--device")
    table.insert(cmd, args.device)
  end
  if args.title and args.title ~= "" then
    table.insert(cmd, "--title")
    table.insert(cmd, args.title)
  end
  local reuse = args.reuse
  if (reuse == nil or reuse == "") and opts.reuse then
    reuse = opts.reuse
  end
  if reuse == true then
    table.insert(cmd, "--reuse")
  elseif type(reuse) == "string" and reuse ~= "" then
    table.insert(cmd, "--reuse=" .. reuse)
  end
  if as_tab then
    table.insert(cmd, "--tab")
  else
    table.insert(cmd, "--split=" .. opts.split)
    local ratio_pct = math.max(1, math.min(99, math.floor((opts.ratio or 0.35) * 100 + 0.5)))
    table.insert(cmd, "--ratio")
    table.insert(cmd, tostring(ratio_pct))
    if ctx and ctx.block_id and ctx.block_id ~= "" then
      table.insert(cmd, "-b")
      table.insert(cmd, ctx.block_id)
    end
  end
  if ctx and ctx.session_id and ctx.session_id ~= "" then
    table.insert(cmd, "-s")
    table.insert(cmd, ctx.session_id)
  end
  table.insert(cmd, "--focus=true")

  local res, err = exec_cli(cmd, 20)
  if res == nil then
    error(err or "rexphone open failed", 0)
  end
  if not res.ok then
    local detail = (res.stderr and res.stderr ~= "" and res.stderr)
      or (res.stdout and res.stdout ~= "" and res.stdout)
      or "rexphone open failed"
    error(detail:gsub("%s+$", ""), 0)
  end
  return (res.stdout or ""):gsub("%s+$", "")
end

local function list_devices()
  local res, err = exec_cli({ "devices", "--json" }, 12)
  if res == nil or not res.ok or not res.stdout or res.stdout == "" then
    local detail = (err and err ~= "" and err)
      or (res and res.stderr and res.stderr ~= "" and res.stderr)
      or (res and res.stdout and res.stdout ~= "" and res.stdout)
      or "failed to list phones"
    return nil, detail
  end
  local ok, decoded = pcall(rex.json.decode, res.stdout)
  if not ok or type(decoded) ~= "table" then
    return nil, "invalid JSON from rexphone devices"
  end
  return decoded, nil
end

function M.setup(opts)
  opts = opts or {}
  for k, v in pairs(defaults) do
    if opts[k] == nil then opts[k] = v end
  end
  if not placement[opts.split] then
    error("rexphone: split must be right, left, above, or below, not " .. tostring(opts.split), 0)
  end

  rex.action{
    name = "rexphone_pick",
    title = "Open Phone Pane",
    description = "Pick an Android phone, iPhone, or Lusor Cloud phone to open beside this pane.",
    category = "Phones",
    keywords = "phone mobile android ios iphone emulator simulator cloud lusor live view",
    run = function(ctx)
      local data, err = list_devices()
      local items = {}
      local by_key = {}
      local phones = (data and type(data.phones) == "table") and data.phones or {}

      for _, phone in ipairs(phones) do
        local platform = phone.platform == "ios" and "iPhone" or "Android"
        local link = link_names[phone.link] or tostring(phone.link or "")
        local subtitle = platform .. " · " .. link .. " · " .. tostring(phone.detail or "")
        table.insert(items, {
          id = phone.key,
          title = phone.name or phone.key,
          subtitle = subtitle,
          detail = phone.state or "",
          icon = phone.route == "cloud" and "globe" or "terminal",
        })
        by_key[phone.key] = phone
      end

      if data == nil and err and err ~= "" then
        local clean_err = tostring(err):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")
        if clean_err == "" then clean_err = "failed to list phones" end
        table.insert(items, {
          id = "__error__",
          title = "Could not list phones",
          subtitle = clean_err,
          detail = "Run rexphone doctor",
          icon = "link",
        })
      elseif #items == 0 then
        table.insert(items, {
          id = "__empty__",
          title = "No phones detected",
          subtitle = "Connect Android (USB/Wi-Fi/Emulator), iPhone (USB/tunnel/Simulator), or set LUSOR_API_KEY",
          detail = "Or paste a Live View URL",
          icon = "link",
        })
      end

      local choice = rex.ui.pick{
        title = "Open Phone Pane",
        placeholder = "Filter phones or paste a Lusor Live View URL",
        items = items,
        allow_other = true,
      }
      if choice == nil or choice == "__empty__" or choice == "__error__" then return end

      local args = {}
      if type(choice) == "table" and type(choice.text) == "string" then
        local text = choice.text:gsub("^%s+", ""):gsub("%s+$", "")
        if text == "" then return end
        if text:match("^https?://") then
          args.url = text
          args.title = "Lusor Live View"
        else
          args.device = text
        end
      elseif type(choice) == "string" then
        local picked = by_key[choice]
        args.device = choice
        if picked and picked.name then args.title = picked.name end
      else
        return
      end

      return open_via_cli(ctx, opts, args, false)
    end,
  }

  rex.action{
    name = "rexphone_open",
    title = "Open Phone Pane (Direct)",
    description = "Open a specific phone key or Live View URL in a split.",
    category = "Phones",
    keywords = "phone android ios lusor open split",
    args = { device = "string?", url = "string?", title = "string?", reuse = "string?" },
    run = function(ctx, args)
      return open_via_cli(ctx, opts, args or {}, false)
    end,
  }

  rex.action{
    name = "rexphone_open_tab",
    title = "Open Phone Tab",
    description = "Open an Android or iPhone pane in a new tab.",
    category = "Phones",
    keywords = "phone android ios lusor tab window",
    args = { device = "string?", url = "string?", title = "string?", reuse = "string?" },
    run = function(ctx, args)
      return open_via_cli(ctx, opts, args or {}, true)
    end,
  }

  if opts.key then
    rex.bind(opts.key, "rexphone_pick")
  end
end

return M
