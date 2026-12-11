// @description Full-featured bridge connecting Discord Phoenix (Sunbird) to discord-phoenix-mcp (Claude, Codex, Antigravity, Cursor, VS Code, a1pa)
// @version 1.2.0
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
  allowWrite: {
    type: "switch",
    title: "Allow write actions from AI agents",
    description: "Allows connected AI agents to send/edit/delete messages, upload files/emojis, react, pin, and update profile/status.",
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

function unpad(k) {
  return String(k || "").replace(/^0+/, "") || "0";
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
  if (msg.poll && msg.poll.question && msg.poll.question.text) {
    extras.push("[poll:" + msg.poll.question.text + "]");
  }
  const stickers = Array.isArray(msg.sticker_items) ? msg.sticker_items : [];
  for (let i = 0; i < stickers.length; i++) {
    extras.push("[sticker:" + (stickers[i].name || stickers[i].id) + "]");
  }
  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
  if (reactions.length > 0) {
    const rx = reactions
      .slice(0, 8)
      .map((r) => {
        const em = r.emoji || {};
        const tag = em.id ? (em.name || "emoji") + ":" + em.id : em.name || "?";
        return tag + "x" + (r.count || 1);
      })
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

function encodeReactionEmoji(raw) {
  const s = String(raw || "").trim();
  // Accept "<:name:123>", "<a:name:123>", "name:123", or unicode emoji like "🔥"
  const custom = s.match(/^<a?:([^:>]+):(\d+)>$/);
  if (custom) return encodeURIComponent(custom[1] + ":" + custom[2]);
  if (/^[^:\s]+:\d+$/.test(s)) return encodeURIComponent(s);
  return encodeURIComponent(s);
}

function requireWrite() {
  if (!settings.allowWrite) {
    return { ok: false, error: "Write actions are disabled in Sunbird plugin settings (allowWrite=false)." };
  }
  return null;
}

function formatApiError(prefix, res) {
  let detail = "";
  try {
    detail = String(res.text() || "").slice(0, 400);
  } catch {
    detail = "";
  }
  return prefix + " HTTP " + res.status + (detail ? ": " + detail : "");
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

async function loadGuildNamesMap() {
  const map = {};
  try {
    const rows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM guilds LIMIT 500");
    for (let i = 0; i < rows.length; i++) {
      const g = safeJson(rows[i].v);
      const props = (g && g.properties) || g;
      if (props && props.id && props.name) map[String(props.id)] = String(props.name);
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

function formatAvatarUrl(userId, hash, animatedExt) {
  if (!hash) return "none";
  const ext = animatedExt && String(hash).startsWith("a_") ? "gif" : "png";
  return "https://cdn.discordapp.com/avatars/" + userId + "/" + hash + "." + ext + "?size=512";
}

async function handleQuery(payload) {
  try {
    const action = String((payload && payload.action) || "").trim();

    // -----------------------------------------------------------------------
    // 1. Discovery & Read
    // -----------------------------------------------------------------------
    if (action === "me") {
      const me = await phoenix.discord.me().catch(() => null);
      const selRows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'selected' LIMIT 1").catch(() => []);
      const sel = selRows.length > 0 ? safeJson(selRows[0].v) : null;
      const lines = [
        "Current user: " +
          (me ? (me.global_name || me.username) + " (@" + me.username + ", uid=" + me.id + ")" : "unknown"),
      ];
      if (me && me.avatar) lines.push("Avatar: " + formatAvatarUrl(me.id, me.avatar, true));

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
        text: "Servers (" + list.length + "):\n" + list.map((g) => "- guild_id=" + g.id + " | " + g.name).join("\n"),
      };
    }

    if (action === "dms") {
      const limit = Math.min(Math.max(1, Number(payload.limit) || 50), 150);
      const [rows, usersMap] = await Promise.all([
        phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM channels WHERE k LIKE '00000000000000000000:%' LIMIT 500"),
        loadUsersMap(),
      ]);
      const dms = [];
      for (let i = 0; i < rows.length; i++) {
        const c = safeJson(rows[i].v);
        if (!c || !c.id) continue;
        dms.push({ id: String(c.id), last: pad20(c.last_message_id || "0"), label: formatDmLabel(c, usersMap) });
      }
      dms.sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
      const top = dms.slice(0, limit);
      if (top.length === 0) return { ok: true, text: "No DMs found." };
      return {
        ok: true,
        text: "Recent DMs (" + top.length + "):\n" + top.map((d) => "- channel_id=" + d.id + " | " + d.label).join("\n"),
      };
    }

    if (action === "channels") {
      const guildId = String(payload.guildId || "").trim();
      if (!guildId) return { ok: false, error: "Missing guildId." };
      const includeVoice = Boolean(payload.includeVoice);
      const prefix = pad20(guildId) + ":%";
      const [gRows, cRows, tRows] = await Promise.all([
        phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM guilds WHERE k = ? LIMIT 1", pad20(guildId)).catch(() => []),
        phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM channels WHERE k LIKE ? LIMIT 1000", prefix),
        phoenix.stores.sql("SELECT k, CAST(v AS TEXT) AS v FROM channel_topics LIMIT 3000").catch(() => []),
      ]);

      const topics = {};
      for (let i = 0; i < tRows.length; i++) {
        const cid = unpad(tRows[i].k);
        const val = safeJson(tRows[i].v);
        const topicText = typeof val === "string" ? val : (val && val.topic) || "";
        if (topicText) topics[cid] = String(topicText).slice(0, 80);
      }

      const gObj = gRows.length > 0 ? safeJson(gRows[0].v) : null;
      const gName = (gObj && gObj.properties && gObj.properties.name) || (gObj && gObj.name) || guildId;
      const allowed = { 0: 1, 5: 1, 10: 1, 11: 1, 12: 1, 15: 1, 16: 1 };
      if (includeVoice) {
        allowed[2] = 1;
        allowed[13] = 1;
        allowed[4] = 1;
      }
      const list = [];
      for (let i = 0; i < cRows.length; i++) {
        const c = safeJson(cRows[i].v);
        if (!c || !c.id || !allowed[c.type]) continue;
        list.push(c);
      }
      list.sort((a, b) => (a.position || 0) - (b.position || 0));
      if (list.length === 0) return { ok: true, text: "No channels found in this server." };

      const typeTag = { 2: "[voice] ", 4: "[category] ", 5: "[news] ", 10: "[thread] ", 11: "[thread] ", 12: "[thread] ", 13: "[stage] ", 15: "[forum] ", 16: "[media] " };
      const lines = list.map((c) => {
        const kind = typeTag[c.type] || "";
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
        const relRows = await phoenix.stores.sql("SELECT CAST(v AS TEXT) AS v FROM relationships LIMIT 1000").catch(() => []);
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
      if (!res.ok) return { ok: false, error: formatApiError("Discord read", res) };
      const msgs = res.json();
      if (!Array.isArray(msgs) || msgs.length === 0) return { ok: true, text: "No messages found." };
      msgs.sort((a, b) => (pad20(a.id) < pad20(b.id) ? -1 : pad20(a.id) > pad20(b.id) ? 1 : 0));
      return {
        ok: true,
        text: "Messages (" + msgs.length + ", channel_id=" + channelId + "):\n" + msgs.map(formatMessageLine).join("\n"),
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
      if (!res.ok) return { ok: false, error: formatApiError("Discord search", res) };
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
      return { ok: true, text: "Search results: " + total + " total (showing " + blocks.length + "):\n" + blocks.join("\n") };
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
      if (!res.ok) return { ok: false, error: formatApiError("Discord search", res) };
      const data = res.json() || {};
      const total = Number(data.total_results || 0);
      const groups = Array.isArray(data.messages) ? data.messages : [];
      if (groups.length === 0) return { ok: true, text: "No matches in channel " + channelId + "." };

      const blocks = groups.slice(0, 15).map((grp, idx) => {
        const sorted = grp.slice().sort((a, b) => (pad20(a.id) < pad20(b.id) ? -1 : 1));
        return "--- Hit " + (idx + 1) + " ---\n" + sorted.map(formatMessageLine).join("\n");
      });
      return { ok: true, text: "Search results: " + total + " total (showing " + blocks.length + "):\n" + blocks.join("\n") };
    }

    if (action === "pins") {
      const channelId = String(payload.channelId || "").trim();
      if (!channelId) return { ok: false, error: "Missing channelId." };
      const res = await phoenix.discord.get("/channels/" + encodeURIComponent(channelId) + "/pins");
      if (!res.ok) return { ok: false, error: formatApiError("Discord pins", res) };
      const msgs = res.json();
      if (!Array.isArray(msgs) || msgs.length === 0) return { ok: true, text: "No pinned messages in channel " + channelId + "." };
      return {
        ok: true,
        text: "Pinned messages (" + msgs.length + ", channel_id=" + channelId + "):\n" + msgs.map(formatMessageLine).join("\n"),
      };
    }

    if (action === "user_profile") {
      const userId = String(payload.userId || "").trim();
      if (!userId) return { ok: false, error: "Missing userId." };
      const q = { with_mutual_guilds: "true", with_mutual_friends_count: "true" };
      if (payload.guildId) q.guild_id = String(payload.guildId).trim();
      const res = await phoenix.discord.get("/users/" + encodeURIComponent(userId) + "/profile?" + buildQuery(q));
      if (!res.ok) return { ok: false, error: formatApiError("Discord user profile", res) };
      const d = res.json() || {};
      const u = d.user || {};
      const prof = d.user_profile || {};
      const lines = [
        "User: " + (u.global_name || u.username || userId) + " (@" + (u.username || "?") + ", uid=" + (u.id || userId) + ")",
        "Avatar: " + formatAvatarUrl(u.id || userId, u.avatar, true),
      ];
      if (prof.pronouns) lines.push("Pronouns: " + prof.pronouns);
      if (prof.bio) lines.push("Bio: " + String(prof.bio).replace(/\n/g, " / "));
      if (d.premium_since) lines.push("Nitro since: " + d.premium_since);
      if (d.guild_member) {
        const gm = d.guild_member;
        if (gm.nick) lines.push("Server nick: " + gm.nick);
        if (gm.joined_at) lines.push("Joined server: " + gm.joined_at);
        if (Array.isArray(gm.roles) && gm.roles.length > 0) lines.push("Role IDs: " + gm.roles.join(", "));
      }
      if (Array.isArray(d.mutual_guilds) && d.mutual_guilds.length > 0) {
        const gNames = await loadGuildNamesMap();
        lines.push(
          "Mutual servers (" +
            d.mutual_guilds.length +
            "): " +
            d.mutual_guilds
              .slice(0, 15)
              .map((mg) => (gNames[mg.id] ? gNames[mg.id] + " (" + mg.id + ")" : mg.id))
              .join(", ")
        );
      }
      if (Array.isArray(d.connected_accounts) && d.connected_accounts.length > 0) {
        lines.push(
          "Connections: " +
            d.connected_accounts.map((c) => c.type + ":" + c.name).join(", ")
        );
      }
      return { ok: true, text: lines.join("\n") };
    }

    if (action === "guild_info") {
      const guildId = String(payload.guildId || "").trim();
      if (!guildId) return { ok: false, error: "Missing guildId." };
      const [gRes, rRes] = await Promise.all([
        phoenix.discord.get("/guilds/" + encodeURIComponent(guildId) + "?with_counts=true"),
        phoenix.discord.get("/guilds/" + encodeURIComponent(guildId) + "/roles"),
      ]);
      if (!gRes.ok) return { ok: false, error: formatApiError("Discord guild info", gRes) };
      const g = gRes.json() || {};
      const roles = rRes.ok ? rRes.json() || [] : [];
      const lines = [
        "Server: " + (g.name || guildId) + " (guild_id=" + guildId + ")",
        "Owner ID: " + (g.owner_id || "?"),
      ];
      if (g.description) lines.push("Description: " + g.description);
      if (g.approximate_member_count != null) {
        lines.push(
          "Members: ~" + g.approximate_member_count + " (online: ~" + (g.approximate_presence_count || 0) + ")"
        );
      }
      if (g.premium_tier != null) {
        lines.push("Boost tier: " + g.premium_tier + " (" + (g.premium_subscription_count || 0) + " boosts)");
      }
      if (g.icon) {
        const ext = String(g.icon).startsWith("a_") ? "gif" : "png";
        lines.push("Icon: https://cdn.discordapp.com/icons/" + guildId + "/" + g.icon + "." + ext + "?size=512");
      }
      if (Array.isArray(roles) && roles.length > 0) {
        roles.sort((a, b) => (b.position || 0) - (a.position || 0));
        lines.push(
          "Roles (" +
            roles.length +
            "):\n" +
            roles
              .slice(0, 60)
              .map((r) => "- role_id=" + r.id + " | " + r.name + (r.color ? " (#" + r.color.toString(16).padStart(6, "0") + ")" : ""))
              .join("\n")
        );
      }
      return { ok: true, text: lines.join("\n") };
    }

    // -----------------------------------------------------------------------
    // 2. Emojis & Stickers
    // -----------------------------------------------------------------------
    if (action === "emojis") {
      const guildId = String(payload.guildId || "").trim();
      const needle = String(payload.query || "").trim().toLowerCase();
      const limit = Math.min(Math.max(1, Number(payload.limit) || 100), 300);
      const refresh = Boolean(payload.refresh);

      const guildNames = await loadGuildNamesMap();
      const out = [];

      if (guildId && refresh) {
        const res = await phoenix.discord.get("/guilds/" + encodeURIComponent(guildId) + "/emojis");
        if (!res.ok) return { ok: false, error: formatApiError("Discord emojis", res) };
        const arr = res.json() || [];
        for (let i = 0; i < arr.length; i++) {
          const e = arr[i];
          if (!e || !e.id) continue;
          const hay = ((e.name || "") + " " + e.id).toLowerCase();
          if (needle && hay.indexOf(needle) === -1) continue;
          const syntax = (e.animated ? "<a:" : "<:") + e.name + ":" + e.id + ">";
          out.push("- " + syntax + " | name=" + e.name + " | id=" + e.id + (e.animated ? " [animated]" : ""));
          if (out.length >= limit) break;
        }
        if (out.length === 0) return { ok: true, text: "No custom emojis found." };
        return { ok: true, text: "Emojis in " + (guildNames[guildId] || guildId) + " (" + out.length + "):\n" + out.join("\n") };
      }

      const rows = guildId
        ? await phoenix.stores.sql("SELECT k, CAST(v AS TEXT) AS v FROM guild_emojis WHERE k = ? LIMIT 1", pad20(guildId)).catch(() => [])
        : await phoenix.stores.sql("SELECT k, CAST(v AS TEXT) AS v FROM guild_emojis LIMIT 500").catch(() => []);

      for (let i = 0; i < rows.length; i++) {
        const gid = unpad(rows[i].k);
        const gLabel = guildNames[gid] || gid;
        const arr = safeJson(rows[i].v);
        if (!Array.isArray(arr)) continue;
        for (let j = 0; j < arr.length; j++) {
          const e = arr[j];
          if (!e || !e.id || e.available === false) continue;
          const hay = ((e.name || "") + " " + e.id + " " + gLabel).toLowerCase();
          if (needle && hay.indexOf(needle) === -1) continue;
          const syntax = (e.animated ? "<a:" : "<:") + e.name + ":" + e.id + ">";
          out.push("- " + syntax + " | reaction=" + e.name + ":" + e.id + " | server=" + gLabel + " (" + gid + ")");
          if (out.length >= limit) break;
        }
        if (out.length >= limit) break;
      }

      if (out.length === 0) {
        return { ok: true, text: needle ? 'No custom emojis matching "' + payload.query + '".' : "No custom emojis found." };
      }
      return { ok: true, text: "Available custom emojis (" + out.length + "):\n" + out.join("\n") };
    }

    if (action === "create_emoji") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const guildId = String(payload.guildId || "").trim();
      const name = String(payload.name || "").trim();
      const image = String(payload.imageDataUri || "").trim();
      if (!guildId) return { ok: false, error: "Missing guildId." };
      if (!name) return { ok: false, error: "Missing emoji name." };
      if (!image) return { ok: false, error: "Missing image data URI." };

      const body = { name: name, image: image };
      if (Array.isArray(payload.roles) && payload.roles.length > 0) body.roles = payload.roles;
      const res = await phoenix.discord.post("/guilds/" + encodeURIComponent(guildId) + "/emojis", body);
      if (!res.ok) return { ok: false, error: formatApiError("Discord create emoji", res) };
      const e = res.json() || {};
      const syntax = (e.animated ? "<a:" : "<:") + (e.name || name) + ":" + (e.id || "?") + ">";
      return { ok: true, text: "Created emoji " + syntax + " (emoji_id=" + (e.id || "?") + ", guild_id=" + guildId + ")." };
    }

    if (action === "delete_emoji") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const guildId = String(payload.guildId || "").trim();
      const emojiId = String(payload.emojiId || "").trim();
      if (!guildId || !emojiId) return { ok: false, error: "Missing guildId or emojiId." };
      const res = await phoenix.discord.delete("/guilds/" + encodeURIComponent(guildId) + "/emojis/" + encodeURIComponent(emojiId));
      if (!res.ok) return { ok: false, error: formatApiError("Discord delete emoji", res) };
      return { ok: true, text: "Deleted emoji " + emojiId + " from guild " + guildId + "." };
    }

    if (action === "stickers") {
      const guildId = String(payload.guildId || "").trim();
      const needle = String(payload.query || "").trim().toLowerCase();
      const limit = Math.min(Math.max(1, Number(payload.limit) || 80), 200);
      const guildNames = await loadGuildNamesMap();
      const rows = guildId
        ? await phoenix.stores.sql("SELECT k, CAST(v AS TEXT) AS v FROM guild_stickers WHERE k = ? LIMIT 1", pad20(guildId)).catch(() => [])
        : await phoenix.stores.sql("SELECT k, CAST(v AS TEXT) AS v FROM guild_stickers LIMIT 500").catch(() => []);

      const out = [];
      for (let i = 0; i < rows.length; i++) {
        const gid = unpad(rows[i].k);
        const gLabel = guildNames[gid] || gid;
        const arr = safeJson(rows[i].v);
        if (!Array.isArray(arr)) continue;
        for (let j = 0; j < arr.length; j++) {
          const s = arr[j];
          if (!s || !s.id || s.available === false) continue;
          const hay = ((s.name || "") + " " + (s.tags || "") + " " + (s.description || "") + " " + gLabel).toLowerCase();
          if (needle && hay.indexOf(needle) === -1) continue;
          out.push(
            "- sticker_id=" +
              s.id +
              " | " +
              s.name +
              (s.tags ? " (tags: " + s.tags + ")" : "") +
              " | server=" +
              gLabel
          );
          if (out.length >= limit) break;
        }
        if (out.length >= limit) break;
      }
      if (out.length === 0) return { ok: true, text: "No custom stickers found." };
      return { ok: true, text: "Available stickers (" + out.length + "):\n" + out.join("\n") };
    }

    // -----------------------------------------------------------------------
    // 3. Messaging, Attachments, Reactions, Pins, Polls, Threads
    // -----------------------------------------------------------------------
    if (action === "request_upload_urls") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const files = Array.isArray(payload.files) ? payload.files : [];
      if (!channelId || files.length === 0) return { ok: false, error: "Missing channelId or files." };
      const res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/attachments", { files: files });
      if (!res.ok) return { ok: false, error: formatApiError("Discord attachment upload request", res) };
      return { ok: true, text: res.text() };
    }

    if (action === "send") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const content = String(payload.content || "").trim();
      const replyTo = String(payload.replyTo || "").trim();
      const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
      const stickerIds = Array.isArray(payload.stickerIds) ? payload.stickerIds : [];
      const suppressEmbeds = Boolean(payload.suppressEmbeds);

      if (!channelId) return { ok: false, error: "Missing channelId." };
      if (!content && attachments.length === 0 && stickerIds.length === 0) {
        return { ok: false, error: "Provide content, attachments, or sticker_ids." };
      }

      const chunks = content ? splitForDiscord(content) : [""];
      const sentIds = [];
      for (let i = 0; i < chunks.length; i++) {
        const body = {};
        if (chunks[i]) body.content = chunks[i];
        if (i === 0 && replyTo) body.message_reference = { message_id: replyTo };
        if (i === 0 && attachments.length > 0) body.attachments = attachments;
        if (i === 0 && stickerIds.length > 0) body.sticker_ids = stickerIds;
        if (suppressEmbeds) body.flags = 4;

        const res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/messages", body);
        if (!res.ok) return { ok: false, error: formatApiError("Discord send", res) };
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
          (attachments.length ? " with " + attachments.length + " attachment(s)" : "") +
          (sentIds.length ? " (id=" + sentIds.join(",") + ")" : "") +
          ".",
      };
    }

    if (action === "edit_message") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const messageId = String(payload.messageId || "").trim();
      const content = String(payload.content || "");
      if (!channelId || !messageId) return { ok: false, error: "Missing channelId or messageId." };
      const res = await phoenix.discord.patch(
        "/channels/" + encodeURIComponent(channelId) + "/messages/" + encodeURIComponent(messageId),
        { content: content }
      );
      if (!res.ok) return { ok: false, error: formatApiError("Discord edit message", res) };
      return { ok: true, text: "Edited message id=" + messageId + " in channel_id=" + channelId + "." };
    }

    if (action === "delete_message") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const messageId = String(payload.messageId || "").trim();
      if (!channelId || !messageId) return { ok: false, error: "Missing channelId or messageId." };
      const res = await phoenix.discord.delete(
        "/channels/" + encodeURIComponent(channelId) + "/messages/" + encodeURIComponent(messageId)
      );
      if (!res.ok) return { ok: false, error: formatApiError("Discord delete message", res) };
      return { ok: true, text: "Deleted message id=" + messageId + " from channel_id=" + channelId + "." };
    }

    if (action === "react") {
      const channelId = String(payload.channelId || "").trim();
      const messageId = String(payload.messageId || "").trim();
      const emoji = String(payload.emoji || "").trim();
      const mode = String(payload.mode || "add").trim().toLowerCase();
      const burst = Boolean(payload.burst);
      if (!channelId || !messageId || !emoji) return { ok: false, error: "Missing channelId, messageId, or emoji." };

      const enc = encodeReactionEmoji(emoji);
      const basePath = "/channels/" + encodeURIComponent(channelId) + "/messages/" + encodeURIComponent(messageId) + "/reactions/" + enc;

      if (mode === "list") {
        const typeParam = burst ? "?type=1&limit=50" : "?limit=50";
        const res = await phoenix.discord.get(basePath + typeParam);
        if (!res.ok) return { ok: false, error: formatApiError("Discord list reactions", res) };
        const users = res.json() || [];
        if (!Array.isArray(users) || users.length === 0) return { ok: true, text: "No users reacted with " + emoji + "." };
        return {
          ok: true,
          text:
            "Users who reacted with " +
            emoji +
            " (" +
            users.length +
            "):\n" +
            users.map((u) => "- uid=" + u.id + " | " + (u.global_name || u.username) + " (@" + u.username + ")").join("\n"),
        };
      }

      const blocked = requireWrite();
      if (blocked) return blocked;
      const q = burst ? "?type=1" : "";
      if (mode === "remove") {
        const res = await phoenix.discord.delete(basePath + "/@me" + q);
        if (!res.ok) return { ok: false, error: formatApiError("Discord remove reaction", res) };
        return { ok: true, text: "Removed reaction " + emoji + " from message " + messageId + "." };
      }
      const res = await phoenix.discord.put(basePath + "/@me" + q);
      if (!res.ok) return { ok: false, error: formatApiError("Discord add reaction", res) };
      return { ok: true, text: "Added " + (burst ? "super-" : "") + "reaction " + emoji + " to message " + messageId + "." };
    }

    if (action === "pin_message") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const messageId = String(payload.messageId || "").trim();
      const unpin = Boolean(payload.unpin);
      if (!channelId || !messageId) return { ok: false, error: "Missing channelId or messageId." };
      const p = "/channels/" + encodeURIComponent(channelId) + "/pins/" + encodeURIComponent(messageId);
      const res = unpin ? await phoenix.discord.delete(p) : await phoenix.discord.put(p);
      if (!res.ok) return { ok: false, error: formatApiError(unpin ? "Discord unpin" : "Discord pin", res) };
      return { ok: true, text: (unpin ? "Unpinned" : "Pinned") + " message " + messageId + " in channel " + channelId + "." };
    }

    if (action === "send_poll") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const question = String(payload.question || "").trim();
      const rawAnswers = Array.isArray(payload.answers) ? payload.answers : [];
      if (!channelId || !question || rawAnswers.length < 2) {
        return { ok: false, error: "Provide channelId, question, and at least 2 answers." };
      }
      const duration = Math.min(Math.max(1, Number(payload.durationHours) || 24), 768);
      const answers = rawAnswers.slice(0, 10).map((ans) => {
        if (typeof ans === "string") return { poll_media: { text: ans } };
        const media = { text: String(ans.text || "") };
        if (ans.emoji) {
          const custom = String(ans.emoji).match(/^<a?:([^:>]+):(\d+)>$/);
          if (custom) media.emoji = { name: custom[1], id: custom[2] };
          else if (/^[^:\s]+:\d+$/.test(String(ans.emoji))) {
            const parts = String(ans.emoji).split(":");
            media.emoji = { name: parts[0], id: parts[1] };
          } else {
            media.emoji = { name: String(ans.emoji) };
          }
        }
        return { poll_media: media };
      });
      const body = {
        poll: {
          question: { text: question },
          answers: answers,
          duration: duration,
          allow_multiselect: Boolean(payload.allowMultiselect),
          layout_type: 1,
        },
      };
      if (payload.content) body.content = String(payload.content);
      const res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/messages", body);
      if (!res.ok) return { ok: false, error: formatApiError("Discord send poll", res) };
      const sent = safeJson(res.text());
      return { ok: true, text: "Created poll in channel_id=" + channelId + (sent && sent.id ? " (message_id=" + sent.id + ")" : "") + "." };
    }

    if (action === "create_thread") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      const name = String(payload.name || "").trim();
      const messageId = String(payload.messageId || "").trim();
      if (!channelId || !name) return { ok: false, error: "Missing channelId or thread name." };

      const duration = Number(payload.autoArchiveDuration) || 1440;
      let res;
      if (messageId) {
        res = await phoenix.discord.post(
          "/channels/" + encodeURIComponent(channelId) + "/messages/" + encodeURIComponent(messageId) + "/threads",
          { name: name.slice(0, 100), auto_archive_duration: duration }
        );
      } else {
        const body = {
          name: name.slice(0, 100),
          auto_archive_duration: duration,
          type: payload.isPrivate ? 12 : 11,
        };
        if (payload.initialMessage) body.message = { content: String(payload.initialMessage) };
        res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/threads", body);
      }
      if (!res.ok) return { ok: false, error: formatApiError("Discord create thread", res) };
      const t = res.json() || {};
      return { ok: true, text: "Created thread #" + (t.name || name) + " (channel_id=" + (t.id || "?") + ")." };
    }

    if (action === "open_dm") {
      const userId = String(payload.userId || "").trim();
      if (!userId) return { ok: false, error: "Missing userId." };
      const res = await phoenix.discord.post("/users/@me/channels", { recipients: [userId] });
      if (!res.ok) return { ok: false, error: formatApiError("Discord open DM", res) };
      const ch = res.json() || {};
      return { ok: true, text: "DM channel ready: channel_id=" + (ch.id || "?") + " (recipient uid=" + userId + ")." };
    }

    if (action === "typing") {
      const channelId = String(payload.channelId || "").trim();
      if (!channelId) return { ok: false, error: "Missing channelId." };
      const res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/typing", {});
      if (!res.ok) return { ok: false, error: formatApiError("Discord typing", res) };
      return { ok: true, text: "Triggered typing indicator in channel_id=" + channelId + "." };
    }

    // -----------------------------------------------------------------------
    // 4. Profile, Avatar, Banner, Nickname & Status
    // -----------------------------------------------------------------------
    if (action === "update_profile") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const guildId = String(payload.guildId || "").trim();
      const updated = [];

      if (guildId) {
        const body = {};
        if (payload.nickname !== undefined) body.nick = payload.nickname;
        if (payload.avatarDataUri !== undefined) body.avatar = payload.avatarDataUri;
        if (payload.bannerDataUri !== undefined) body.banner = payload.bannerDataUri;
        if (payload.bio !== undefined) body.bio = payload.bio;
        if (Object.keys(body).length === 0) {
          return { ok: false, error: "Provide at least one field to update (nickname, avatar, banner, bio)." };
        }
        const res = await phoenix.discord.patch("/guilds/" + encodeURIComponent(guildId) + "/members/@me", body);
        if (!res.ok) return { ok: false, error: formatApiError("Discord server profile update", res) };
        return { ok: true, text: "Updated server profile in guild_id=" + guildId + " (" + Object.keys(body).join(", ") + ")." };
      }

      // Global user fields (PATCH /users/@me)
      const userBody = {};
      if (payload.globalName !== undefined) userBody.global_name = payload.globalName;
      if (payload.avatarDataUri !== undefined) userBody.avatar = payload.avatarDataUri;
      if (payload.bannerDataUri !== undefined) userBody.banner = payload.bannerDataUri;
      if (payload.accentColor !== undefined) userBody.accent_color = payload.accentColor;

      if (Object.keys(userBody).length > 0) {
        const res = await phoenix.discord.patch("/users/@me", userBody);
        if (!res.ok) return { ok: false, error: formatApiError("Discord profile update (/users/@me)", res) };
        updated.push.apply(updated, Object.keys(userBody));
      }

      // Global profile metadata (PATCH /users/@me/profile)
      const profileBody = {};
      if (payload.bio !== undefined) profileBody.bio = payload.bio;
      if (payload.pronouns !== undefined) profileBody.pronouns = payload.pronouns;
      if (Object.keys(profileBody).length > 0) {
        const res = await phoenix.discord.patch("/users/@me/profile", profileBody);
        if (!res.ok) return { ok: false, error: formatApiError("Discord profile update (/users/@me/profile)", res) };
        updated.push.apply(updated, Object.keys(profileBody));
      }

      if (updated.length === 0) {
        return { ok: false, error: "Provide at least one field to update (avatar, banner, global_name, bio, pronouns, accent_color)." };
      }
      return { ok: true, text: "Updated global Discord profile (" + updated.join(", ") + ")." };
    }

    if (action === "set_status") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const body = {};
      if (payload.status) body.status = String(payload.status);
      if (payload.clearCustomStatus) {
        body.custom_status = null;
      } else if (payload.text !== undefined || payload.emojiName !== undefined || payload.emojiId !== undefined) {
        body.custom_status = {
          text: payload.text || null,
          emoji_name: payload.emojiName || null,
          emoji_id: payload.emojiId || null,
          expires_at: payload.expiresAt || null,
        };
      }
      if (Object.keys(body).length === 0) {
        return { ok: false, error: "Provide status (online/idle/dnd/invisible), text, emoji, or clear_custom_status." };
      }
      const res = await phoenix.discord.patch("/users/@me/settings", body);
      if (!res.ok) return { ok: false, error: formatApiError("Discord set status", res) };
      return { ok: true, text: "Updated Discord status (" + Object.keys(body).join(", ") + ")." };
    }

    // -----------------------------------------------------------------------
    // 5. Server Management (Roles, Invites, Channels)
    // -----------------------------------------------------------------------
    if (action === "manage_role") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const guildId = String(payload.guildId || "").trim();
      const userId = String(payload.userId || "").trim();
      const roleId = String(payload.roleId || "").trim();
      const remove = Boolean(payload.remove);
      if (!guildId || !userId || !roleId) return { ok: false, error: "Missing guildId, userId, or roleId." };
      const p =
        "/guilds/" +
        encodeURIComponent(guildId) +
        "/members/" +
        encodeURIComponent(userId) +
        "/roles/" +
        encodeURIComponent(roleId);
      const res = remove ? await phoenix.discord.delete(p) : await phoenix.discord.put(p);
      if (!res.ok) return { ok: false, error: formatApiError("Discord manage role", res) };
      return {
        ok: true,
        text: (remove ? "Removed" : "Added") + " role " + roleId + " for user " + userId + " in guild " + guildId + ".",
      };
    }

    if (action === "create_invite") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const channelId = String(payload.channelId || "").trim();
      if (!channelId) return { ok: false, error: "Missing channelId." };
      const body = {
        max_age: payload.maxAge != null ? Number(payload.maxAge) : 86400,
        max_uses: payload.maxUses != null ? Number(payload.maxUses) : 0,
        temporary: Boolean(payload.temporary),
      };
      const res = await phoenix.discord.post("/channels/" + encodeURIComponent(channelId) + "/invites", body);
      if (!res.ok) return { ok: false, error: formatApiError("Discord create invite", res) };
      const inv = res.json() || {};
      return { ok: true, text: "Created invite: https://discord.gg/" + (inv.code || "?") + " (channel_id=" + channelId + ")." };
    }

    if (action === "create_channel") {
      const blocked = requireWrite();
      if (blocked) return blocked;
      const guildId = String(payload.guildId || "").trim();
      const name = String(payload.name || "").trim();
      if (!guildId || !name) return { ok: false, error: "Missing guildId or channel name." };
      const kindMap = { text: 0, voice: 2, category: 4, news: 5, stage: 13, forum: 15 };
      const body = {
        name: name,
        type: kindMap[String(payload.kind || "text").toLowerCase()] ?? 0,
      };
      if (payload.topic) body.topic = String(payload.topic);
      if (payload.parentId) body.parent_id = String(payload.parentId);
      if (payload.nsfw !== undefined) body.nsfw = Boolean(payload.nsfw);
      const res = await phoenix.discord.post("/guilds/" + encodeURIComponent(guildId) + "/channels", body);
      if (!res.ok) return { ok: false, error: formatApiError("Discord create channel", res) };
      const c = res.json() || {};
      return { ok: true, text: "Created channel #" + (c.name || name) + " (channel_id=" + (c.id || "?") + ", guild_id=" + guildId + ")." };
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
    "[discord-mcp v1.2] " +
      formatLinkStatus("MCP Hub", linkState.mcp) +
      " | " +
      formatLinkStatus("a1pa", linkState.a1pa) +
      " | write: " +
      (settings.allowWrite ? "enabled" : "disabled")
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

phoenix.log.info(
  "discord-mcp v1.2.0 loaded (MCP:" + (settings.mcpPort || 47622) + ", a1pa:" + (settings.a1paPort || 47621) + ")"
);
pollLoop("mcp", () => settings.mcpPort);
pollLoop("a1pa", () => settings.a1paPort);
