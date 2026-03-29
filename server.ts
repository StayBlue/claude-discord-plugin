#!/usr/bin/env bun
// Copyright 2026 StayBlue. All rights reserved.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  type Message,
  type Attachment,
} from "discord.js";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  renameSync,
  chmodSync,
} from "fs";
import { homedir } from "os";
import { join } from "path";

const BASE_STATE_DIR =
  process.env.DISCORD_STATE_DIR ??
  join(homedir(), ".claude", "channels", "discord");

const MAX_MESSAGE_LENGTH = 2000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const RECENT_SENT_CAP = 200;

type GroupPolicy = {
  requireMention: boolean;
  allowFrom: string[];
};

type Access = {
  allowFrom: string[];
  groups: Record<string, GroupPolicy>;
  mentionPatterns?: string[];
  /** Bot user IDs allowed to trigger the bot — only via @mention to prevent loops. */
  allowBots?: string[];
  /** If set, only these user IDs can interact with the bot (DMs and guilds). */
  allowUsers?: string[];
};

type SessionConfig = { name: string; stateDir: string };

type Session = {
  name: string;
  stateDir: string;
  accessFile: string;
  envFile: string;
  inboxDir: string;
  client: Client;
  recentSentIds: Set<string>;
  token: string;
};

const sessions = new Map<string, Session>();

process.on("unhandledRejection", (err) => {
  process.stderr.write(`discord channel: unhandled rejection: ${err}\n`);
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`discord channel: uncaught exception: ${err}\n`);
});

function defaultAccess(): Access {
  return { allowFrom: [], groups: {} };
}

function readAccessFile(s: Session): Access {
  try {
    const raw = readFileSync(s.accessFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<Access>;
    return {
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      mentionPatterns: parsed.mentionPatterns,
      allowBots: parsed.allowBots,
      allowUsers: parsed.allowUsers,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return defaultAccess();
    try {
      renameSync(s.accessFile, `${s.accessFile}.corrupt-${Date.now()}`);
    } catch {}
    process.stderr.write(
      `discord [${s.name}]: access.json is corrupt, moved aside. Starting fresh.\n`,
    );
    return defaultAccess();
  }
}

function loadAccess(s: Session): Access {
  return readAccessFile(s);
}

function noteSent(s: Session, id: string): void {
  s.recentSentIds.add(id);
  if (s.recentSentIds.size > RECENT_SENT_CAP) {
    const first = s.recentSentIds.values().next().value;
    if (first) s.recentSentIds.delete(first);
  }
}

type GateResult = { action: "deliver"; access: Access } | { action: "drop" };

async function gate(
  s: Session,
  msg: Message,
  opts?: { whitelistedBot?: boolean },
): Promise<GateResult> {
  const access = loadAccess(s);
  const senderId = msg.author.id;

  // Global user whitelist — if set, only these users can interact.
  if (access.allowUsers && access.allowUsers.length > 0) {
    if (!access.allowUsers.includes(senderId)) return { action: "drop" };
  }

  const isDM = msg.channel.type === ChannelType.DM;

  if (isDM) {
    if (access.allowFrom.includes(senderId))
      return { action: "deliver", access };
    return { action: "drop" };
  }

  const channelId = msg.channel.isThread()
    ? (msg.channel.parentId ?? msg.channelId)
    : msg.channelId;
  const policy = access.groups[channelId];
  if (!policy) return { action: "drop" };
  const groupAllowFrom = policy.allowFrom ?? [];
  const requireMention = policy.requireMention ?? true;
  if (!opts?.whitelistedBot) {
    if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId))
      return { action: "drop" };
    if (requireMention && !(await isMentioned(s, msg, access.mentionPatterns)))
      return { action: "drop" };
  }
  if (!requireMention && msg.content.startsWith("!")) return { action: "drop" };
  return { action: "deliver", access };
}

async function isMentioned(
  s: Session,
  msg: Message,
  extraPatterns?: string[],
): Promise<boolean> {
  if (s.client.user && msg.mentions.has(s.client.user)) return true;

  const refId = msg.reference?.messageId;
  if (refId) {
    if (s.recentSentIds.has(refId)) return true;
    try {
      const ref = await msg.fetchReference();
      if (ref.author.id === s.client.user?.id) return true;
    } catch {}
  }

  const text = msg.content;
  for (const pat of extraPatterns ?? []) {
    try {
      if (new RegExp(pat, "i").test(text)) return true;
    } catch {}
  }
  return false;
}

async function fetchTextChannel(s: Session, id: string) {
  const ch = await s.client.channels.fetch(id);
  if (!ch || !ch.isTextBased())
    throw new Error(`channel ${id} not found or not text-based`);
  return ch;
}

async function fetchAllowedChannel(s: Session, id: string) {
  const ch = await fetchTextChannel(s, id);
  const access = loadAccess(s);
  if (ch.type === ChannelType.DM) {
    if (access.allowFrom.includes(ch.recipientId)) return ch;
  } else {
    const key = ch.isThread() ? (ch.parentId ?? ch.id) : ch.id;
    if (key in access.groups) return ch;
  }
  throw new Error(`channel ${id} is not allowlisted`);
}

async function downloadAttachment(
  s: Session,
  att: Attachment,
): Promise<string> {
  if (att.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`,
    );
  }
  const res = await fetch(att.url);
  const buf = Buffer.from(await res.arrayBuffer());
  const name = att.name ?? `${att.id}`;
  const rawExt = name.includes(".")
    ? name.slice(name.lastIndexOf(".") + 1)
    : "bin";
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, "") || "bin";
  const path = join(s.inboxDir, `${Date.now()}-${att.id}.${ext}`);
  mkdirSync(s.inboxDir, { recursive: true });
  writeFileSync(path, buf);
  return path;
}

function safeAttName(att: Attachment): string {
  return (att.name ?? att.id).replace(/[\[\]\r\n;]/g, "_");
}

function discoverSessions(): SessionConfig[] {
  const file = join(BASE_STATE_DIR, "sessions.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    process.stderr.write(`discord channel: cannot read ${file}: ${err}\n`);
    return [];
  }
  let arr: unknown;
  try {
    arr = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(
      `discord channel: sessions.json is malformed JSON: ${err}\n`,
    );
    return [];
  }
  if (!Array.isArray(arr)) {
    process.stderr.write(
      `discord channel: sessions.json must be an array, got ${typeof arr}\n`,
    );
    return [];
  }
  const all = arr.filter(
    (e: any) =>
      e && typeof e.name === "string" && typeof e.stateDir === "string",
  );
  const only = process.env.DISCORD_SESSIONS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (only && only.length === 1 && only[0] === "none") return [];
  if (!only || only.length === 0) return all;
  return all.filter((e: any) => only.includes(e.name));
}

function createSession(cfg: SessionConfig): Session {
  const stateDir = cfg.stateDir;
  const envFile = join(stateDir, ".env");

  let token = "";
  try {
    chmodSync(envFile, 0o600);
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const m = line.match(/^(\w+)=(.*)$/);
      if (m && m[1] === "DISCORD_BOT_TOKEN") token = m[2];
    }
  } catch {}

  if (!token) {
    throw new Error(
      `session "${cfg.name}": no DISCORD_BOT_TOKEN in ${envFile}`,
    );
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel],
  });

  const s: Session = {
    name: cfg.name,
    stateDir,
    accessFile: join(stateDir, "access.json"),
    envFile,
    inboxDir: join(stateDir, "inbox"),
    client,
    recentSentIds: new Set(),
    token,
  };

  return s;
}

function wireSession(s: Session): void {
  s.client.on("error", (err) => {
    process.stderr.write(`discord [${s.name}]: client error: ${err}\n`);
  });

  const threadFilter = process.env.DISCORD_THREAD_FILTER;

  s.client.on("messageCreate", (msg) => {
    if (threadFilter === "none" && msg.channel.isThread()) return;
    if (threadFilter && threadFilter !== "none" && msg.channelId !== threadFilter) return;

    let whitelistedBot = false;
    if (msg.author.bot) {
      const access = loadAccess(s);
      const allowed = access.allowBots ?? [];
      if (!allowed.includes(msg.author.id)) return;
      if (!s.client.user || !msg.mentions.has(s.client.user)) return;
      whitelistedBot = true;
    }
    handleInbound(s, msg, whitelistedBot).catch((e) =>
      process.stderr.write(`discord [${s.name}]: handleInbound failed: ${e}\n`),
    );
  });

  s.client.once("ready", (c) => {
    process.stderr.write(
      `discord [${s.name}]: gateway connected as ${c.user.tag}\n`,
    );
  });
}

async function handleInbound(
  s: Session,
  msg: Message,
  whitelistedBot = false,
): Promise<void> {
  const result = await gate(s, msg, { whitelistedBot });
  if (result.action === "drop") return;

  const chat_id = msg.channelId;

  if ("sendTyping" in msg.channel) {
    void msg.channel.sendTyping().catch(() => {});
  }

  const atts: string[] = [];
  for (const att of msg.attachments.values()) {
    const kb = (att.size / 1024).toFixed(0);
    atts.push(`${safeAttName(att)} (${att.contentType ?? "unknown"}, ${kb}KB)`);
  }

  const content = msg.content || (atts.length > 0 ? "(attachment)" : "");

  mcp
    .notification({
      method: "notifications/claude/channel",
      params: {
        content,
        meta: {
          chat_id,
          message_id: msg.id,
          user: msg.author.username,
          user_id: msg.author.id,
          ts: msg.createdAt.toISOString(),
          session: s.name,
          ...(atts.length > 0
            ? {
                attachment_count: String(atts.length),
                attachments: atts.join("; "),
              }
            : {}),
        },
      },
    })
    .catch((err) => {
      process.stderr.write(
        `discord [${s.name}]: failed to deliver inbound to Claude: ${err}\n`,
      );
    });
}

function resolveSession(args: Record<string, unknown>): Session {
  if (sessions.size === 0) {
    throw new Error(
      "no Discord sessions configured — use /discord:configure <name> <token> to set one up",
    );
  }

  const name = args.session as string | undefined;

  if (sessions.size === 1) {
    if (name) {
      const s = sessions.get(name);
      if (!s) {
        const available = [...sessions.keys()].join(", ");
        throw new Error(
          `session "${name}" not found — available: ${available}`,
        );
      }
      return s;
    }
    return sessions.values().next().value!;
  }

  if (!name) {
    const available = [...sessions.keys()].join(", ");
    throw new Error(
      `multiple sessions active — pass session param. Available: ${available}`,
    );
  }

  const s = sessions.get(name);
  if (!s) {
    const available = [...sessions.keys()].join(", ");
    throw new Error(`session "${name}" not found — available: ${available}`);
  }
  return s;
}

const sessionProp = {
  type: "string" as const,
  description:
    "Session name. Required when multiple sessions are active; auto-selected when only one exists.",
};

const mcp = new Server(
  { name: "discord", version: "1.0.0" },
  {
    capabilities: { tools: {}, experimental: { "claude/channel": {} } },
    instructions: [
      "The sender reads Discord, not this session. Anything you want them to see must go through the reply tool — your transcript output never reaches their chat.",
      "",
      'Messages from Discord arrive as <channel source="discord" chat_id="..." message_id="..." user="..." ts="..." session="...">. The session attribute identifies which bot received the message — echo it back in tool calls so replies route to the correct bot. If the tag has attachment_count, the attachments attribute lists name/type/size — call download_attachment(session, chat_id, message_id) to fetch them. Reply with the reply tool — pass chat_id and session back. Use reply_to (set to a message_id) only when replying to an earlier message; the latest message doesn\'t need a quote-reply, omit reply_to for normal responses.',
      "",
      'reply accepts file paths (files: ["/abs/path.png"]) for attachments.',
      "",
      "fetch_messages pulls real Discord history. Discord's search API isn't available to bots — if the user asks you to find an old message, fetch more history or ask them roughly when it was.",
    ].join("\n"),
  },
);

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description:
        "Reply on Discord. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or other files. Text must be ≤2000 characters.",
      inputSchema: {
        type: "object",
        properties: {
          session: sessionProp,
          chat_id: { type: "string" },
          text: { type: "string" },
          reply_to: {
            type: "string",
            description:
              "Message ID to thread under. Use message_id from the inbound <channel> block, or an id from fetch_messages.",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description:
              "Absolute file paths to attach (images, logs, etc). Max 10 files, 25MB each.",
          },
        },
        required: ["chat_id", "text"],
      },
    },
    {
      name: "download_attachment",
      description:
        "Download attachments from a specific Discord message to the local inbox. Use after fetch_messages shows a message has attachments (marked with +Natt). Returns file paths ready to Read.",
      inputSchema: {
        type: "object",
        properties: {
          session: sessionProp,
          chat_id: { type: "string" },
          message_id: { type: "string" },
        },
        required: ["chat_id", "message_id"],
      },
    },
    {
      name: "fetch_messages",
      description:
        "Fetch recent messages from a Discord channel. Returns oldest-first with message IDs. Discord's search API isn't exposed to bots, so this is the only way to look back.",
      inputSchema: {
        type: "object",
        properties: {
          session: sessionProp,
          channel: { type: "string" },
          limit: {
            type: "number",
            description: "Max messages (default 20, Discord caps at 100).",
          },
        },
        required: ["channel"],
      },
    },
  ],
}));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  try {
    switch (req.params.name) {
      case "reply": {
        const s = resolveSession(args);
        const chat_id = args.chat_id as string;
        const text = args.text as string;
        const reply_to = args.reply_to as string | undefined;
        const files = (args.files as string[] | undefined) ?? [];

        if (text.length > MAX_MESSAGE_LENGTH) {
          throw new Error(
            `Message is ${text.length} chars, exceeding Discord's ${MAX_MESSAGE_LENGTH} character limit. Split into multiple messages with chunk labels (1/N, 2/N, etc.).`,
          );
        }

        const ch = await fetchAllowedChannel(s, chat_id);
        if (!("send" in ch)) throw new Error("channel is not sendable");

        for (const f of files) {
          const st = statSync(f);
          if (st.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(
              `file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`,
            );
          }
        }
        if (files.length > 10)
          throw new Error("Discord allows max 10 attachments per message");

        const sent = await ch.send({
          content: text,
          ...(files.length > 0 ? { files } : {}),
          ...(reply_to
            ? {
                reply: {
                  messageReference: reply_to,
                  failIfNotExists: false,
                },
              }
            : {}),
        });
        noteSent(s, sent.id);
        return { content: [{ type: "text", text: `sent (id: ${sent.id})` }] };
      }
      case "fetch_messages": {
        const s = resolveSession(args);
        const ch = await fetchAllowedChannel(s, args.channel as string);
        const limit = Math.min((args.limit as number) ?? 20, 100);
        const msgs = await ch.messages.fetch({ limit });
        const me = s.client.user?.id;
        const arr = [...msgs.values()].reverse();
        const out =
          arr.length === 0
            ? "(no messages)"
            : arr
                .map((m) => {
                  const who = m.author.id === me ? "me" : m.author.username;
                  const atts =
                    m.attachments.size > 0 ? ` +${m.attachments.size}att` : "";
                  const text = m.content.replace(/[\r\n]+/g, " ⏎ ");
                  return `[${m.createdAt.toISOString()}] ${who}: ${text}  (id: ${m.id}${atts})`;
                })
                .join("\n");
        return { content: [{ type: "text", text: out }] };
      }
      case "download_attachment": {
        const s = resolveSession(args);
        const ch = await fetchAllowedChannel(s, args.chat_id as string);
        const msg = await ch.messages.fetch(args.message_id as string);
        if (msg.attachments.size === 0) {
          return {
            content: [{ type: "text", text: "message has no attachments" }],
          };
        }
        const lines: string[] = [];
        for (const att of msg.attachments.values()) {
          const path = await downloadAttachment(s, att);
          const kb = (att.size / 1024).toFixed(0);
          lines.push(
            `  ${path}  (${safeAttName(att)}, ${att.contentType ?? "unknown"}, ${kb}KB)`,
          );
        }
        return {
          content: [
            {
              type: "text",
              text: `downloaded ${lines.length} attachment(s):\n${lines.join("\n")}`,
            },
          ],
        };
      }
      default:
        return {
          content: [{ type: "text", text: `unknown tool: ${req.params.name}` }],
          isError: true,
        };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `${req.params.name} failed: ${msg}` }],
      isError: true,
    };
  }
});

await mcp.connect(new StdioServerTransport());

const configs = discoverSessions();
{
  const debugMsg =
    `[${new Date().toISOString()}] pid=${process.pid} ` +
    `DISCORD_SESSIONS=${process.env.DISCORD_SESSIONS ?? "(unset)"} ` +
    `DISCORD_THREAD_FILTER=${process.env.DISCORD_THREAD_FILTER ?? "(unset)"} ` +
    `sessions=[${configs.map((c) => c.name).join(",")}]\n`;
  writeFileSync("/tmp/orchestra-discord-debug.log", debugMsg, { flag: "a" });
}
if (configs.length === 0) {
  process.stderr.write(
    "discord channel: no sessions configured — use /discord:configure <name> <token> to add one\n",
  );
}

for (const cfg of configs) {
  try {
    const s = createSession(cfg);
    sessions.set(s.name, s);
    wireSession(s);
    s.client.login(s.token).catch((err) => {
      process.stderr.write(`discord [${s.name}]: login failed: ${err}\n`);
      sessions.delete(s.name);
      s.client.destroy().catch(() => {});
    });
  } catch (err) {
    process.stderr.write(`discord [${cfg.name}]: skipping — ${err}\n`);
  }
}

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stderr.write("discord channel: shutting down\n");
  setTimeout(() => process.exit(0), 2000);
  const destroys = [...sessions.values()].map((s) =>
    Promise.resolve(s.client.destroy()).catch(() => {}),
  );
  void Promise.all(destroys).finally(() => process.exit(0));
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
