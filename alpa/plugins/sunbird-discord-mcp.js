// @description Connects Discord Phoenix (Sunbird) to discord-phoenix-mcp (Claude Code, Codex, Antigravity, Cursor, VS Code, Claude Desktop) and optionally a1pa
// @version 1.1.0
// @author Alpa
// @permissions gateway discord http

const settings = phoenix.settings.define({
  mcpPort: {
    type: "number",
    title: "MCP Hub port",
    description: "Loopback port (127.0.0.1) for discord-phoenix-mcp (0 to disable).",
    default: 47622,
  },
  a1paPort: {
    type: "number",
    title: "a1pa native bridge port",
    description: "Optional loopback port (127.0.0.1) for a1pa native discord tool (0 to disable).",
    default: 47621,
  },
  allowSend: {
    type: "switch",
    title: "Allow sending Discord messages from AI agents",
    description: "Allows connected MCP agents and a1pa to send Discord messages via the send action.",
    default: true,
  },
});

const MAX_DISCORD_MSG = 1900;
let stopped = false;

const linkState = {
  mcp: { connected: false, lastOkAt: 0, port: 47622 },
  a1pa: { connected: false, lastOkAt: 0, port: 47621 },
};

function pad20(id) {
  const s = String(id || "").trim();
  return s.length >= 20 ? s : "0".repeat(20 - s.length) + s;
}

function safeJson(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function buildQuery(params) {
  const parts = [];
  for (const key of Object.keys(params)) {
    const val = params[key];
    if (val === undefined || val === null || val === "") continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(val)));
  }
  return parts.join("&");
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function formatTs(ts) {
  if (!ts) return "??-?? ??:??";
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "??-?? ??:??";
  return (
    d.getFullYear() +
    "-" +
    pad2(d.getMonth() + 1) +
    "-" +
    pad2(d.getDate()) +
    " " +
    pad2(d.getHours()) +
    ":" +
    pad2(d.getMinutes())
  );
}

function formatMessageLine(msg) {
  const author = msg.author || {};
  const authorId = author.id || "";
  const display = (author.global_name || author.username || "Unknown").trim();
  const uname = author.username || "";
  const who =
    uname && display.toLowerCase() !== uname.toLowerCase()
      ? display + "(@" + uname + " uid=" + authorId + ")"
      : display + "(uid=" + authorId + ")";

  const mentionMap = {};
  const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
  for (let i = 0; i < mentions.length; i++) {
    const m = mentions[i];
    if (m && m.id) mentionMap[m.id] = m.global_name || m.username || m.id;
  }

  let content = String(msg.content || "").trim();
  if (content) {
    content = content
      .replace(/<@!?(\d+)>/g, (_, id) => "@" + (mentionMap[id] || id))
      .replace(/\s*\n+\s*/g, " / ")
      .replace(/[ \t]{2,}/g, " ");
  }

  const extras = [];
  if (msg.message_reference && msg.message_reference.message_id) {
    extras.push("[reply:" + msg.message_reference.message_id + "]");
  }
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i];
    extras.push(
      a.url
        ? "[file:" + (a.filename || "file") + " " + a.url + "]"
        : "[file:" + (a.filename || "file") + "]"
    );
  }
  const embeds = Array.isArray(msg.embeds) ? msg.embeds : [];
  for (let i = 0; i < embeds.length; i++) {
    const e = embeds[i];
    if (e.title) extras.push("[embed:" + e.title + (e.url ? " " + e.url : "") + "]");
    else if (e.url && content.indexOf(e.url) === -1) extras.push(e.url);
  }
  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
  if (reactions.length > 0) {
    const rx = reactions
      .slice(0, 6)
      .map((r) => ((r.emoji && r.emoji.name) || "?") + "x" + (r.count || 1))
      .join(",");
    extras.push("[react:" + rx + "]");
  }

  const body = [content].concat(extras).filter(Boolean).join(" ") || "[empty]";
  const marker = msg.hit ? "* " : "";
  return marker + "[" + formatTs(msg.timestamp) + " id=" + msg.id + "] " + who + ": " + body;
}

function splitForDiscord(text) {
  const clean = String(text || "").trim();
  if (clean.length <= MAX_DISCORD_MSG) return [clean];
  const chunks = [];
  let current = [];
  let currentLen = 0;
  const rawLines = clean.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i];
    while (line.length > MAX_DISCORD_MSG) {
      if (current.length > 0) {
        chunks.push(current.join("\n"));
        current = [];
        currentLen = 0;
      }
      chunks.push(line.slice(0, MAX_DISCORD_MSG));
      line = line.slice(MAX_DISCORD_MSG);
    }
    const add = line.length + 1;
    if (current.length > 0 && currentLen + add > MAX_DISCORD_MSG) {
      chunks.push(current.join("\n"));
      current = [line];
      currentLen = add;
    } else {
      current.push(line);
      currentLen += add;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks;
}

async function loadUsersMap() {
  const map = {};
  try {
    const rows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM users LIMIT 5000");
    for (let i = 0; i < rows.length; i++) {
      const u = safeJson(rows[i].v);
      if (u && u.id) map[u.id] = u;
    }
  } catch {
    // Ignore store errors
  }
  return map;
}

async function loadChannelNamesMap() {
  const map = {};
  try {
    const rows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM channels LIMIT 9500");
    for (let i = 0; i < rows.length; i++) {
      const c = safeJson(rows[i].v);
      if (c && c.id && c.name) map[c.id] = c.name;
    }
  } catch {
    // Ignore store errors
  }
  return map;
}

function formatDmLabel(ch, usersMap) {
  if (ch.name) return ch.name;
  const recipients = Array.isArray(ch.recipients) ? ch.recipients : [];
  if (recipients.length > 0) {
    return recipients
      .map((u) => {
        if (typeof u === "string") {
          const found = usersMap[u];
          return found ? (found.global_name || found.username) + " (@" + found.username + ", uid=" + u + ")" : "uid=" + u;
        }
        return (u.global_name || u.username || "?") + " (@" + (u.username || "?") + ", uid=" + (u.id || "?") + ")";
      })
      .join(", ");
  }
  const ids = Array.isArray(ch.recipient_ids) ? ch.recipient_ids : [];
  if (ids.length > 0) {
    return ids
      .map((id) => {
        const found = usersMap[id];
        return found ? (found.global_name || found.username) + " (@" + found.username + ", uid=" + id + ")" : "uid=" + id;
      })
      .join(", ");
  }
  return "DM " + (ch.id || "?");
}

async function handleQuery(payload) {
  try {
    const action = String((payload && payload.action) || "").trim();

    if (action === "me") {
      const me = await phoenix.discord.me().catch(() => null);
      const selRows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'selected' LIMIT 1").catch(() => []);
      const sel = selRows.length > 0 ? safeJson(selRows[0].v) : null;
      const lines = [
        "Current user: " +
          (me ? (me.global_name || me.username) + " (@" + me.username + ", uid=" + me.id + ")" : "unknown"),
      ];

      let guildLabel = "none (DM view)";
      if (sel && sel.guild_id) {
        const gRows = await phoenix.stores
          .sql("SELECT CAST(v AS TEXT) AS v FROM guilds WHERE k = ? LIMIT 1", pad20(sel.guild_id))
          .catch(() => []);
        const gObj = gRows.length > 0 ? safeJson(gRows[0].v) : null;
        const gName = (gObj && gObj.properties && gObj.properties.name) || (gObj && gObj.name) || sel.guild_id;
        guildLabel = gName + " (guild_id=" + sel.guild_id + ")";
      }
      lines.push("Open server: " + guildLabel);

      let chLabel = "none";
      if (sel && sel.channel_id) {
        const gk = sel.guild_id ? pad20(sel.guild_id) : "00000000000000000000";
        const cRows = await phoenix.stores
          .sql("SELECT CAST(v AS TEXT) AS v FROM channels WHERE k = ? LIMIT 1", gk + ":" + pad20(sel.channel_id))
          .catch(() => []);
        const cObj = cRows.length > 0 ? safeJson(cRows[0].v) : null;
        if (cObj) {
          const usersMap = cObj.name ? {} : await loadUsersMap();
          const name = cObj.name ? "#" + cObj.name : formatDmLabel(cObj, usersMap);
          chLabel = name + " (channel_id=" + sel.channel_id + ")";
        } else {
          chLabel = "channel_id=" + sel.channel_id;
        }
      }
      lines.push("Open channel: " + chLabel);
      return { ok: true, text: lines.join("\n") };
    }

    if (action === "guilds") {
      const rows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM guilds LIMIT 500");
      const list = [];
      for (let i = 0; i < rows.length; i++) {
        const g = safeJson(rows[i].v);
        if (!g) continue;
        const props = g.properties || g;
        if (props && props.id && props.name) {
          list.push({ id: String(props.id), name: String(props.name) });
        }
      }
      list.sort((a, b) => a.name.localeCompare(b.name));
      if (list.length === 0) return { ok: true, text: "No servers found." };
      return {
        ok: true,
        text:
          "Servers (" +
          list.length +
          "):\n" +
          list.map((g) => "- guild_id=" + g.id + " | " + g.name).join("\n"),
      };
    }

    if (action === "dms") {
      const limit = Math.min(Math.max(1, Number(payload.limit) || 50), 150);
      const [rows, usersMap] = await Promise.all([
        phoenix.stores.sql(
          "SELECT CAST(v AS TEXT) AS v FROM channels WHERE k LIKE '00000000000000000000:%' LIMIT 500"
        ),
        loadUsersMap(),
      ]);
      const dms = [];
      for (let i = 0; i < rows.length; i++) {
        const c = safeJson(rows[i].v);
        if (!c || !c.id) continue;
        dms.push({
          id: String(c.id),
          last: pad20(c.last_message_id || "0"),
          label: formatDmLabel(c, usersMap),
        });
      }
      dms.sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
      const top = dms.slice(0, limit);
      if (top.length === 0) return { ok: true, text: "No DMs found." };
      return {
        ok: true,
        text:
          "Recent DMs (" +
          top.length +
          "):\n" +
          top.map((d) => "- channel_id=" + d.id + " | " + d.label).join("\n"),
      };
    }

    if (action === "channels") {
      const guildId = String(payload.guildId || "").trim();
      if (!guildId) return { ok: false, error: "Missing guildId." };
      const prefix = pad20(guildId) + ":%";
      const [gRows, cRows, tRows] = await Promise.all([
        phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM guilds WHERE k = ? LIMIT 1", pad20(guildId)).catch(() => []),
        phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM channels WHERE k LIKE ? LIMIT 1000", prefix),
        phoenix.stores.sql("SELECT k, CAST(v AS TEXT) AS v FROM channel_topics LIMIT 3000").catch(() => []),
      ]);

      const topics = {};
      for (let i = 0; i < tRows.length; i++) {
        const key = String(tRows[i].k || "");
        const cid = key.replace(/^0+/, "") || key;
        const val = safeJson(tRows[i].v);
        const topicText = typeof val === "string" ? val : (val && val.topic) || "";
        if (topicText) topics[cid] = String(topicText).slice(0, 80);
      }

      const gObj = gRows.length > 0 ? safeJson(gRows[0].v) : null;
      const gName = (gObj && gObj.properties && gObj.properties.name) || (gObj && gObj.name) || guildId;
      const allowed = { 0: 1, 5: 1, 10: 1, 11: 1, 12: 1, 15: 1 };
      const list = [];
      for (let i = 0; i < cRows.length; i++) {
        const c = safeJson(cRows[i].v);
        if (!c || !c.id || !allowed[c.type]) continue;
        list.push(c);
      }
      list.sort((a, b) => (a.position || 0) - (b.position || 0));
      if (list.length === 0) return { ok: true, text: "No text channels found in this server." };

      const lines = list.map((c) => {
        const kind = c.type === 10 || c.type === 11 || c.type === 12 ? "[thread] " : "";
        const topic = topics[String(c.id)] ? " | topic: " + topics[String(c.id)] : "";
        return "- channel_id=" + c.id + " | " + kind + "#" + (c.name || c.id) + topic;
      });
      return { ok: true, text: "Channels in " + gName + " (" + list.length + "):\n" + lines.join("\n") };
    }

    if (action === "members") {
      const needle = String(payload.query || "").trim().toLowerCase();
      const limit = Math.min(Math.max(1, Number(payload.limit) || 50), 100);
      const guildId = String(payload.guildId || "").trim();
      const usersMap = await loadUsersMap();
      const dmByUser = {};

      const dmRows = await phoenix.stores
        .sql("SELECT CAST(v AS TEXT) AS v FROM channels WHERE k LIKE '00000000000000000000:%' LIMIT 500")
        .catch(() => []);
      for (let i = 0; i < dmRows.length; i++) {
        const c = safeJson(dmRows[i].v);
        if (!c || c.type !== 1) continue;
        const ids = Array.isArray(c.recipient_ids)
          ? c.recipient_ids
          : Array.isArray(c.recipients)
            ? c.recipients.map((r) => (typeof r === "string" ? r : r && r.id)).filter(Boolean)
            : [];
        if (ids.length === 1) dmByUser[String(ids[0])] = String(c.id);
      }

      const results = [];
      const seen = {};
      function addCandidate(uid, nick, source, userObj) {
        if (!uid || seen[uid] || results.length >= limit) return;
        const u = userObj || usersMap[uid];
        const display = String(nick || (u && (u.global_name || u.username)) || "").trim();
        const uname = String((u && u.username) || "").trim();
        if (!display && !uname) return;
        const hay = (display + " " + uname + " " + uid).toLowerCase();
        if (needle && hay.indexOf(needle) === -1) return;
        seen[uid] = true;
        const dmPart = dmByUser[uid] ? " | dm_channel_id=" + dmByUser[uid] : "";
        results.push("- uid=" + uid + " | " + display + " (@" + uname + ") [" + source + "]" + dmPart);
      }

      if (guildId) {
        const mRows = await phoenix.stores
          .sql("SELECT CAST(v AS TEXT) AS v FROM members WHERE k LIKE ? LIMIT 2000", pad20(guildId) + ":%")
          .catch(() => []);
        for (let i = 0; i < mRows.length; i++) {
          const m = safeJson(mRows[i].v);
          if (!m) continue;
          const uid = String(m.user_id || (m.user && m.user.id) || "");
          addCandidate(uid, m.nick, "member", m.user);
        }
      } else {
        const relRows = await phoenix.stores
          .sql("SELECT CAST(v AS TEXT) AS v FROM relationships LIMIT 1000")
          .catch(() => []);
        for (let i = 0; i < relRows.length; i++) {
          const r = safeJson(relRows[i].v);
          if (r && r.type === 1 && r.id) addCandidate(String(r.id), null, "friend", null);
        }
        for (const uid of Object.keys(usersMap)) {
          addCandidate(uid, null, "cached", usersMap[uid]);
        }
      }

      if (results.length === 0) {
        return { ok: true, text: needle ? 'No users matching "' + payload.query + '".' : "No cached users found." };
      }
      return { ok: true, text: "Users (" + results.length + "):\n" + results.join("\n") };
    }

    if (action === "read") {
      const channelId = String(payload.channelId || "").trim();
      if (!channelId) return { ok: false, error: "Missing channelId." };
      const limit = Math.min(Math.max(1, Number(payload.limit) || 50), 100);
      const q = { limit: limit };
      if (payload.around) q.around = String(payload.around);
      else if (payload.before) q.before = String(payload.before);
      else if (payload.after) q.after = String(payload.after);

      const res = await phoenix.discord.get("/channels/" + encodeURIComponent(channelId) + "/messages?" + buildQuery(q));
      if (!res.ok) {
        return { ok: false, error: "Discord API HTTP " + res.status + ": " + res.text().slice(0, 300) };
      }
      const msgs = res.json();
      if (!Array.isArray(msgs) || msgs.length === 0) {
        return { ok: true, text: "No messages found." };
      }
      msgs.sort((a, b) => {
        const ka = pad20(a.id);
        const kb = pad20(b.id);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      const lines = msgs.map(formatMessageLine);
      return {
        ok: true,
        text: "Messages (" + msgs.length + ", channel_id=" + channelId + "):\n" + lines.join("\n"),
      };
    }

    if (action === "search_guild") {
      const guildId = String(payload.guildId || "").trim();
      const qText = String(payload.query || "").trim();
      if (!guildId) return { ok: false, error: "Missing guildId." };
      if (!qText && !payload.authorId && !payload.has && !payload.channelId) {
        return { ok: false, error: "Provide at least query, author_id, channel_id, or has." };
      }
      const q = {};
      if (qText) q.content = qText;
      if (payload.channelId) q.channel_id = String(payload.channelId);
      if (payload.authorId) q.author_id = String(payload.authorId);
      if (payload.has) q.has = String(payload.has);
      if (payload.offset && Number(payload.offset) > 0) q.offset = Number(payload.offset);

      const res = await phoenix.discord.get("/guilds/" + encodeURIComponent(guildId) + "/messages/search?" + buildQuery(q));
      if (!res.ok) {
        return { ok: false, error: "Discord search HTTP " + res.status + ": " + res.text().slice(0, 300) };
      }
      const data = res.json() || {};
      const total = Number(data.total_results || 0);
      const groups = Array.isArray(data.messages) ? data.messages : [];
      if (groups.length === 0) return { ok: true, text: "No matches in guild " + guildId + "." };

      const chNames = await loadChannelNamesMap();
      const blocks = groups.slice(0, 15).map((grp, idx) => {
        const hit = grp.find((m) => m.hit) || grp[0];
        const cid = hit && hit.channel_id ? String(hit.channel_id) : "?";
        const chLabel = chNames[cid] ? "#" + chNames[cid] + " (" + cid + ")" : cid;
        const sorted = grp.slice().sort((a, b) => (pad20(a.id) < pad20(b.id) ? -1 : 1));
        return "--- Hit " + (idx + 1) + " [" + chLabel + "] ---\n" + sorted.map(formatMessageLine).join("\n");
      });
      return {
        ok: true,
        text: "Search results: " + total + " total (showing " + blocks.length + "):\n" + blocks.join("\n"),
      };
    }

    if (action === "search_channel") {
      const channelId = String(payload.channelId || "").trim();
      const qText = String(payload.query || "").trim();
      if (!channelId) return { ok: false, error: "Missing channelId." };
      if (!qText && !payload.authorId && !payload.has) {
        return { ok: false, error: "Provide at least query, author_id, or has." };
      }
      const q = {};
      if (qText) q.content = qText;
      if (payload.authorId) q.author_id = String(payload.authorId);
      if (payload.has) q.has = String(payload.has);
      if (payload.offset && Number(payload.offset) > 0) q.offset = Number(payload.offset);

      const res = await phoenix.discord.get("/channels/" + encodeURIComponent(channelId) + "/messages/search?" + buildQuery(q));
      if (!res.ok) {
        return { ok: false, error: "Discord search HTTP " + res.status + ": " + res.text().slice(0, 300) };
      }
      const data = res.json() || {};
      const total = Number(data.total_results || 0);
      const groups = Array.isArray(data.messages) ? data.messages : [];
      if (groups.length === 0) return { ok: true, text: "No matches in channel " + channelId + "." };

      const blocks = groups.slice(0, 15).map((grp, idx) => {
        const sorted = grp.slice().sort((a, b) => (pad20(a.id) < pad20(b.id) ? -1 : 1));
        return "--- Hit " + (idx + 1) + " ---\n" + sorted.map(formatMessageLine).join("\n");
      });
      return {
        ok: true,
        text: "Search results: " + total + " total (showing " + blocks.length + "):\n" + blocks.join("\n"),
      };
    }

    if (action === "send") {
      if (!settings.allowSend) {
        return { ok: false, error: "Sending messages from AI agents is disabled in Sunbird plugin settings." };
      }
      const channelId = String(payload.channelId || "").trim();
      const content = String(payload.content || "").trim();
      const replyTo = String(payload.replyTo || "").trim();
      if (!channelId) return { ok: false, error: "Missing channelId." };
      if (!content) return { ok: false, error: "Missing content." };

      const chunks = splitForDiscord(content);
      const sentIds = [];
      for (let i = 0; i < chunks.length; i++) {
        const body = { content: chunks[i] };
        if (i === 0 && replyTo) {
          body.message_reference = { message_id: replyTo };
        }
        const res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/messages", body);
        if (!res.ok) {
          return {
            ok: false,
            error: "Discord send HTTP " + res.status + ": " + res.text().slice(0, 300),
          };
        }
        const sent = safeJson(res.text());
        if (sent && sent.id) sentIds.push(String(sent.id));
        if (i + 1 < chunks.length) await phoenix.sleep(400);
      }
      return {
        ok: true,
        text:
          "Sent " +
          chunks.length +
          " message(s) to channel_id=" +
          channelId +
          (sentIds.length ? " (id=" + sentIds.join(",") + ")" : "") +
          ".",
      };
    }

    return { ok: false, error: "Unsupported action: " + action };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

async function pollLoop(key, getPort) {
  while (!stopped) {
    const rawPort = Math.round(Number(getPort()) || 0);
    if (rawPort < 1024 || rawPort > 65535) {
      linkState[key].connected = false;
      linkState[key].port = 0;
      await phoenix.sleep(5000);
      continue;
    }
    linkState[key].port = rawPort;
    const base = "http://127.0.0.1:" + rawPort;
    try {
      const res = await phoenix.fetch(base + "/poll", { method: "GET" });
      if (res.status === 204) {
        linkState[key].connected = true;
        linkState[key].lastOkAt = Date.now();
        continue;
      }
      if (res.status === 200) {
        linkState[key].connected = true;
        linkState[key].lastOkAt = Date.now();
        const req = res.json();
        if (req && req.id && req.payload) {
          const result = await handleQuery(req.payload);
          await phoenix.fetch(base + "/reply", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: {
              id: req.id,
              ok: Boolean(result.ok),
              text: result.text || "",
              error: result.error || "",
            },
          });
        }
        continue;
      }
      linkState[key].connected = false;
      await phoenix.sleep(2000);
    } catch {
      linkState[key].connected = false;
      await phoenix.sleep(2500);
    }
  }
}

function formatLinkStatus(label, st) {
  if (!st.port) return label + ": disabled";
  const age = st.lastOkAt ? Math.round((Date.now() - st.lastOkAt) / 1000) : -1;
  return st.connected
    ? label + " (127.0.0.1:" + st.port + "): connected (" + age + "s ago)"
    : label + " (127.0.0.1:" + st.port + "): waiting";
}

function replyStatus(ctx) {
  ctx.reply(
    "[discord-mcp] " +
      formatLinkStatus("MCP Hub", linkState.mcp) +
      " | " +
      formatLinkStatus("a1pa", linkState.a1pa) +
      " | send: " +
      (settings.allowSend ? "enabled" : "disabled")
  );
}

phoenix.commands.register({
  name: "mcp",
  description: "Check Discord Phoenix MCP bridge status",
  execute(_args, ctx) {
    replyStatus(ctx);
  },
});

phoenix.commands.register({
  name: "a1pa",
  description: "Check Discord Phoenix <-> a1pa & MCP bridge status",
  execute(_args, ctx) {
    replyStatus(ctx);
  },
});

phoenix.onUnload(() => {
  stopped = true;
});

phoenix.log.info("discord-mcp plugin loaded (MCP:" + (settings.mcpPort || 47622) + ", a1pa:" + (settings.a1paPort || 47621) + ")");
pollLoop("mcp", () => settings.mcpPort);
pollLoop("a1pa", () => settings.a1paPort);
