#!/usr/bin/env node
/*
 * agent-phone: your AI coding agents, on your phone, through Telegram.
 *
 *   node agent-phone.js setup          connect your bot and your agents
 *   node agent-phone.js test           send a test question to your phone
 *   node agent-phone.js status         show what is connected
 *   node agent-phone.js auto           questions reach the phone only when you are away (default)
 *   node agent-phone.js always         questions reach the phone every time
 *   node agent-phone.js off            nothing is sent to the phone
 *   node agent-phone.js done <when>    "task finished" notes: away (default) | auto | always | off
 *   node agent-phone.js send "text"    send yourself a message (works from any agent or script)
 *   node agent-phone.js run -- <cmd>   run any command and get a message when it ends
 *   node agent-phone.js uninstall      disconnect everything and remove the saved token
 *
 * Needs Node 18+. No other dependencies.
 * Nothing is ever approved without an answer from you.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');

const HOME = os.homedir();
const DIR = process.env.AGENT_PHONE_HOME || path.join(HOME, '.agent-phone');
const CONFIG = path.join(DIR, 'config.json');
const INSTALLED = path.join(DIR, 'agent-phone.js');
const PENDING = path.join(DIR, 'pending');
const INBOX = path.join(DIR, 'inbox');
const TASKS = path.join(DIR, 'tasks');
const JOBS = path.join(DIR, 'jobs');
const ENDED = path.join(DIR, 'ended');
const LOCK = path.join(DIR, 'poll.lock');
const OFFSET = path.join(DIR, 'offset');
const MODE = path.join(DIR, 'mode');
const API = process.env.AGENT_PHONE_API || 'https://api.telegram.org';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const OLD_DIR = path.join(CLAUDE_DIR, 'phone-bridge'); // the earlier, Claude-only version

const WAIT_MINUTES = 480; // after this, only the prompt on the PC remains
const AWAY_SECONDS = 120;
const SEEN_SECONDS = Number(process.env.AGENT_PHONE_SEEN) || 10; // still using the PC this long after a task ended: you saw it
const NOTE_MINUTES = 60; // how long a note waits for you to leave the PC
const QUICK_SECONDS = Number(process.env.AGENT_PHONE_QUICK) || 60; // shorter tasks only send a note if you are away

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const remove = (f) => { try { fs.unlinkSync(f); } catch {} };
const makeDirs = () => { for (const d of [PENDING, INBOX, TASKS, JOBS, ENDED]) fs.mkdirSync(d, { recursive: true }); };

// Lets Node close by itself. Calling process.exit() right after a network call
// can crash Node on Windows, and the agent would then ignore your answer.
function finish(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 5000).unref();
}

let cfg = null;

function mode() {
  try { return fs.readFileSync(MODE, 'utf8').trim() || 'auto'; } catch { return 'auto'; }
}

// ---------- plain wording ----------

// Removes Markdown and code so the text reads like a normal message.
function plain(s) {
  return String(s || '')
    .replace(/<(system-reminder|pasted_content)[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]{4,}\|?\s*$/gm, '')
    .replace(/^\s*\|(.*)\|\s*$/gm, (_, row) => '• ' + row.split('|').map((c) => c.trim()).filter(Boolean).join(' - '))
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Shortens at the end of a sentence where possible, otherwise at a word.
function short(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const end = Math.max(...['. ', '! ', '? ', '.\n', '!\n', '?\n', '\n'].map((x) => cut.lastIndexOf(x)));
  if (end > n * 0.4) return cut.slice(0, end + 1).trim();
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), n * 0.6)).trim() + '…';
}

const oneLine = (s, n) => short(plain(s).replace(/\s+/g, ' '), n);

function duration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'less than a minute';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  return `${h} hour${h === 1 ? '' : 's'}${m % 60 ? ` ${m % 60} min` : ''}`;
}

const fileName = (p) => String(p).split(/[\\/]/).pop();
const commandOf = (input) => (Array.isArray(input.command) ? input.command.join(' ') : typeof input.command === 'string' ? input.command : '');

// Only adds warnings. Never says that something is safe.
function warnings(cmd) {
  const w = [];
  if (/\b(rm|rmdir|del|erase|rd|unlink|shred|Remove-Item)\b|--delete\b|\bgit\s+(clean|reset\s+--hard)|\bDROP\s+(TABLE|DATABASE)/i.test(cmd)) w.push('This may delete things.');
  if (/\bgit\s+push\b|\bnpm\s+publish\b|\bgh\s+(pr|release|repo)\s+create/i.test(cmd)) w.push('This may put your work online.');
  if (/\b(npm|pnpm|yarn|pip3?|brew|winget|choco|apt(-get)?|cargo|go)\s+(-\S+\s+)*(i|install|add|get)\b/i.test(cmd)) w.push('This may install software.');
  if (/\b(sudo|runas)\b/i.test(cmd)) w.push('This asks for administrator rights.');
  return w;
}

// What the agent wants, in everyday words.
function explain(agent, tool, input) {
  const cmd = commandOf(input);
  const patch = cmd.includes('*** Begin Patch') || tool === 'apply_patch';
  if (patch) {
    const files = [...(cmd || JSON.stringify(input)).matchAll(/\*\*\* (Add|Update|Delete) File: ([^\n\\"]+)/g)];
    const verb = { Add: 'create', Update: 'change', Delete: 'DELETE' };
    const lines = files.slice(0, 15).map((f) => `• ${verb[f[1]]} ${f[2].trim()}`);
    if (files.length > 15) lines.push(`• and ${files.length - 15} more files`);
    return `${agent} wants to change files:\n${lines.join('\n') || '(tap Show details to see which)'}`;
  }
  if (cmd) {
    const shown = cmd.length > 300 ? cmd.slice(0, 300) + `…\n(${cmd.length - 300} more characters. Tap Show details to see all of it.)` : cmd;
    const why = input.description ? `\n\nWhat ${agent} says it is for:\n${oneLine(input.description, 300)}` : '';
    const warn = warnings(cmd).map((x) => '\n⚠️ ' + x).join('');
    return `${agent} wants to run a command on your computer.${why}\n${warn}\n\nThe command:\n${shown}`;
  }
  const file = input.file_path || input.notebook_path || input.path;
  if (file && (input.old_string !== undefined || /edit/i.test(tool))) return `${agent} wants to change the file "${fileName(file)}".\n\nWhere it is:\n${file}`;
  if (file && /write|create/i.test(tool)) return `${agent} wants to create or replace the file "${fileName(file)}".\n\nWhere it is:\n${file}`;
  if (file && /read|view/i.test(tool)) return `${agent} wants to read the file "${fileName(file)}".\n\nWhere it is:\n${file}`;
  if (input.url) return `${agent} wants to open a web page:\n${input.url}`;
  if (/search/i.test(tool) && input.query) return `${agent} wants to search for:\n${short(String(input.query), 300)}`;
  const mcp = String(tool).match(/^mcp__(.+?)__(.+)$/);
  if (mcp) {
    const id = /^[0-9a-f-]{30,}$/i.test(mcp[1]);
    return `${agent} wants to use "${mcp[2].replace(/[_-]+/g, ' ')}" in ${id ? 'one of your connected apps' : mcp[1].replace(/[_-]+/g, ' ')}.\n\n(Tap Show details to see exactly what it will send.)`;
  }
  return `${agent} wants to use the tool "${tool}".\n\n(Tap Show details to see more.)`;
}

function details(tool, input) {
  if (commandOf(input)) return commandOf(input);
  if (input.old_string !== undefined) return `${input.file_path}\n\nOLD TEXT:\n${input.old_string}\n\nNEW TEXT:\n${input.new_string}`;
  if (input.content && input.file_path) return `${input.file_path}\n\n${input.content}`;
  return `${tool}\n${JSON.stringify(input, null, 2)}`;
}

// ---------- are you at the PC? ----------
// Seconds since the last mouse or keyboard input, or null if unknown.

const WINDOWS_IDLE = (loop) => `
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Idle {
  [StructLayout(LayoutKind.Sequential)] struct L { public uint s; public uint t; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref L l);
  public static uint Seconds() {
    L l = new L(); l.s = 8;
    if (!GetLastInputInfo(ref l)) throw new Exception("no input info");
    return unchecked((uint)Environment.TickCount - l.t) / 1000;
  }
}
'@
${loop ? `while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { [Console]::Out.WriteLine([Idle]::Seconds()); Start-Sleep 3 }` : '[Idle]::Seconds()'}`;
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
const run = (file, args) => execFileSync(file, args, {
  encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e7,
});

function idleSeconds() {
  try {
    if (process.env.AGENT_PHONE_FAKE_IDLE) return Number(fs.readFileSync(process.env.AGENT_PHONE_FAKE_IDLE, 'utf8'));
    let v;
    if (process.platform === 'darwin') {
      const m = run('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem']).match(/"HIDIdleTime"\s*=\s*(\d+)/);
      v = m ? Number(m[1]) / 1e9 : NaN;
    } else if (process.platform === 'win32') {
      v = parseInt(run('powershell.exe', psArgs(WINDOWS_IDLE(false))), 10);
    } else {
      v = parseInt(run('xprintidle', []), 10) / 1000;
    }
    return Number.isFinite(v) ? Math.floor(v) : null;
  } catch { return null; }
}

// Keeps checking. get() gives undefined at first, then seconds, or null if unknown.
function watchIdle() {
  let latest;
  if (process.platform === 'win32' && !process.env.AGENT_PHONE_FAKE_IDLE) {
    // One long-lived helper: starting PowerShell for every check is slow.
    const child = spawn('powershell.exe', psArgs(WINDOWS_IDLE(true)), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (d) => {
      const n = parseInt(String(d).trim().split(/\s+/).pop(), 10);
      if (Number.isFinite(n)) latest = n;
    });
    child.on('error', () => { latest = null; });
    child.on('exit', () => { latest = null; });
    return { get: () => latest, stop: () => child.kill() };
  }
  let checked = 0;
  return {
    get: () => {
      if (Date.now() - checked > (process.env.AGENT_PHONE_FAKE_IDLE ? 100 : 2000)) { latest = idleSeconds(); checked = Date.now(); }
      return latest;
    },
    stop: () => {},
  };
}

// Resolves true once you are away, or false when shouldStop() says so.
// With seenAfter (a time), also false if you use the PC later than that.
async function waitUntilAway(shouldStop, seenAfter = Infinity) {
  const limit = cfg.awaySeconds || AWAY_SECONDS;
  const watch = watchIdle();
  try {
    while (!shouldStop()) {
      if (mode() === 'always') return true;
      const idle = watch.get();
      if (idle === null) return true; // cannot tell, so do not leave you waiting
      if (idle !== undefined && idle >= limit) return true;
      if (idle !== undefined && Date.now() - idle * 1000 > seenAfter) return false;
      await sleep(process.env.AGENT_PHONE_FAKE_IDLE ? 150 : 2000);
    }
    return false;
  } finally { watch.stop(); }
}

// ---------- Claude Code: was it already answered on the PC? ----------
// Claude Code writes the result of every tool call to the session log. Once
// the result for this call is there, the prompt is gone.

const endedSince = (session, start) => {
  try { return fs.statSync(path.join(ENDED, safeName(session))).mtimeMs > start; } catch { return false; }
};

function readFrom(file, pos, max) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, Math.min(fs.fstatSync(fd).size - pos, max)));
    fs.readSync(fd, buf, 0, buf.length, pos);
    return { text: buf.toString('utf8'), end: pos + buf.length };
  } finally { fs.closeSync(fd); }
}

function answeredOnPc(ev) {
  const start = Date.now();
  let log = ev.transcript_path || '';
  if (ev.agent_id && log) {
    const sub = path.join(log.replace(/\.jsonl$/, ''), 'subagents', `agent-${ev.agent_id}.jsonl`);
    if (fs.existsSync(sub)) log = sub;
  }
  let id = null;
  let pos = 0;
  let carry = '';
  let checked = 0;
  let done = false;
  return () => {
    if (done || Date.now() - checked < 1000) return done;
    checked = Date.now();
    if (endedSince(ev.session_id, start)) return (done = true);
    try {
      if (!id) {
        const { text, end } = readFrom(log, Math.max(0, fs.statSync(log).size - 4e6), 32e6);
        const calls = [];
        const results = new Set();
        for (const line of text.split('\n')) {
          if (!line.includes('"tool_use') && !line.includes('"tool_result"')) continue;
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (!e.message || !Array.isArray(e.message.content)) continue;
          for (const b of e.message.content) {
            if (b.type === 'tool_use' && b.name === ev.tool_name) calls.push(b);
            if (b.type === 'tool_result') results.add(b.tool_use_id);
          }
        }
        const open = calls.filter((c) => !results.has(c.id));
        const same = open.filter((c) => JSON.stringify(c.input) === JSON.stringify(ev.tool_input));
        const hit = same.pop() || (open.length === 1 ? open[0] : null);
        if (hit) { id = hit.id; pos = end; }
        return false;
      }
      const { text, end } = readFrom(log, pos, 32e6);
      const hay = carry + text;
      pos = end;
      carry = hay.slice(-200);
      if (hay.includes(`"tool_use_id":"${id}"`)) done = true;
    } catch {}
    return done;
  };
}

// The name of the chat, when the agent keeps one in its log.
function chatTitle(ev) {
  if (ev.session_title) return String(ev.session_title);
  try {
    const log = ev.transcript_path;
    const { text } = readFrom(log, Math.max(0, fs.statSync(log).size - 2e6), 2e6);
    let custom = ''; let ai = '';
    for (const line of text.split('\n')) {
      if (!/^\{"type":"(custom|ai)-title"/.test(line)) continue;
      try { const e = JSON.parse(line); custom = e.customTitle || custom; ai = e.aiTitle || ai; } catch {}
    }
    return custom || ai;
  } catch { return ''; }
}

// ---------- Telegram ----------

async function tg(method, body = {}, timeoutMs = 15000) {
  const res = await fetch(`${API}/bot${cfg.token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
  return data.result;
}

async function say(text, extra = {}) {
  for (let i = 0; ; i++) {
    try {
      return await tg('sendMessage', { chat_id: cfg.chatId, text: text.slice(0, 4000), link_preview_options: { is_disabled: true }, ...extra });
    } catch (e) {
      if (i >= 3 || /^Telegram /.test(e.message)) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}

// Telegram allows one listener per bot, but several agents may be waiting at
// once. Whoever holds the lock listens and sorts answers into INBOX, one file
// per answer; everyone else watches INBOX.

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function takeLock() {
  try {
    fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    try {
      const pid = Number(fs.readFileSync(LOCK, 'utf8'));
      const age = Date.now() - fs.statSync(LOCK).mtimeMs;
      if (pid === process.pid) return true;
      if (pid ? !alive(pid) : age > 60000) remove(LOCK);
    } catch {}
    return false;
  }
}

function releaseLock() {
  try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.unlinkSync(LOCK); } catch {}
}

// Each waiting prompt has a file named after its message: "<pid> <time sent>".
function livePending() {
  const live = new Map();
  for (const id of fs.readdirSync(PENDING)) {
    let pid; let date;
    try { [pid, date] = fs.readFileSync(path.join(PENDING, id), 'utf8').split(' ').map(Number); } catch { continue; }
    if (alive(pid)) live.set(id, date || 0); else remove(path.join(PENDING, id));
  }
  return live;
}

function deliver(messageId, updateId, answer) {
  const file = path.join(INBOX, `${messageId}_${updateId}.json`);
  fs.writeFileSync(file + '.tmp', JSON.stringify(answer));
  fs.renameSync(file + '.tmp', file);
}

async function route(u) {
  const live = livePending();
  if (u.callback_query) {
    const q = u.callback_query;
    if (!q.message || q.from.id !== cfg.userId) return;
    const id = String(q.message.message_id);
    const ok = live.has(id);
    if (ok) deliver(id, u.update_id, { button: q.data });
    await tg('answerCallbackQuery', {
      callback_query_id: q.id,
      ...(ok ? {} : { text: 'This one is already closed.' }),
    }).catch(() => {});
    return;
  }
  const m = u.message;
  if (!m || !m.text || !m.from || m.from.id !== cfg.userId || m.chat.id !== cfg.chatId) return;
  let id = m.reply_to_message && String(m.reply_to_message.message_id);
  if (!id) {
    // A message typed before a prompt was sent cannot be an answer to it.
    const open = [...live].filter(([, date]) => m.date >= date);
    if (!open.length) return;
    if (open.length === 1) id = open[0][0];
  }
  if (id && live.has(id)) return deliver(id, u.update_id, { text: m.text });
  await say(id ? 'That chat is not listening to that message anymore. Reply to its newest message, or use the computer.'
    : 'More than one chat is open. Please swipe the message you mean and use Reply.').catch(() => {});
}

async function listenOnce(seconds) {
  let offset = 0;
  try { offset = Number(fs.readFileSync(OFFSET, 'utf8')) || 0; } catch {}
  const updates = await tg('getUpdates', {
    offset, timeout: seconds, allowed_updates: ['message', 'callback_query'],
  }, 20000);
  for (const u of updates) {
    await route(u);
    fs.writeFileSync(OFFSET, String(u.update_id + 1));
  }
}

function takeAnswer(messageId) {
  const files = fs.readdirSync(INBOX)
    .filter((f) => f.startsWith(messageId + '_') && f.endsWith('.json'))
    .sort((x, y) => parseInt(x.split('_')[1], 10) - parseInt(y.split('_')[1], 10));
  if (!files.length) return null;
  const f = path.join(INBOX, files[0]);
  const a = readJson(f);
  remove(f);
  return a;
}

// Sends one message, waits, and passes each answer to onAnswer until it
// returns something other than undefined. null means it ended without one.
async function ask(text, keyboard, shouldStop, onAnswer, { listenSeconds = 10, closed } = {}) {
  const sent = await say(text, { reply_markup: { inline_keyboard: keyboard } });
  const id = String(sent.message_id);
  const mark = path.join(PENDING, id);
  fs.writeFileSync(mark, `${process.pid} ${sent.date || 0}`);
  let result = null;
  let note = closed === undefined ? '💻 Closed. You answered on the computer, or it is no longer needed.' : '';
  try {
    while (!shouldStop()) {
      const a = takeAnswer(id);
      if (a) {
        const r = await onAnswer(a, id);
        if (r !== undefined) { result = r.value; note = r.note; break; }
        continue;
      }
      if (takeLock()) {
        try { await listenOnce(listenSeconds); } catch { await sleep(3000); } finally { releaseLock(); }
        await sleep(20);
      } else {
        await sleep(400);
      }
    }
  } finally {
    remove(mark);
  }
  await tg('editMessageText', {
    chat_id: cfg.chatId, message_id: sent.message_id, text: ((closed === undefined ? text : closed).slice(0, 3600) + '\n\n' + short(note, 300)).trim(),
    link_preview_options: { is_disabled: true },
  }).catch(() => {});
  return result;
}

// ---------- questions you can answer from the phone ----------

async function sendAll(full, replyTo) {
  for (let i = 0; i < Math.min(full.length, 11400); i += 3800) {
    await say(full.slice(i, i + 3800), { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } }).catch(() => {});
  }
  if (full.length > 11400) await say('That is only the first part. The rest is too long for Telegram, so please check it on the computer.').catch(() => {});
}

async function onPermission(agent, ev, project, shouldStop, listenSeconds) {
  const plan = ev.tool_name === 'ExitPlanMode';
  const input = ev.tool_input || {};
  const planText = plan ? plain(input.plan || '') : '';
  const text = plan
    ? `📋 ${agent} made a plan and wants your OK to start\n📁 Project: ${project}\n\n${planText.length > 3000 ? planText.slice(0, 3000) + '…\n(Tap Show details to see all of it.)' : planText || '(No plan text was given.)'}`
    : `🔐 ${agent} needs your OK\n📁 Project: ${project}\n\n${explain(agent, ev.tool_name, input).slice(0, 3300)}`;
  const decision = await ask(text + `\n\nTap a button. Or type a message to say no and tell ${agent} what to do instead.`, [
    [{ text: plan ? '✅ Yes, start' : '✅ Yes, allow', callback_data: 'yes' }, { text: '❌ No', callback_data: 'no' }],
    [{ text: '🔍 Show details', callback_data: 'more' }],
  ], shouldStop, async (a, id) => {
    if (a.button === 'yes') {
      return { value: { behavior: 'allow', ...(plan ? { updatedInput: input } : {}) }, note: '✅ You said yes' };
    }
    if (a.button === 'no') return { value: { behavior: 'deny', message: 'The user said no from their phone.' }, note: '❌ You said no' };
    if (a.button === 'more') {
      await sendAll(plan ? String(input.plan || '') : details(ev.tool_name, input), id);
      return undefined;
    }
    if (a.text) return { value: { behavior: 'deny', message: 'The user said no and replied: ' + a.text }, note: '❌ You said no: ' + a.text };
  }, { listenSeconds });
  return decision && { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

async function onQuestion(agent, ev, project, shouldStop) {
  const input = ev.tool_input || {};
  const answers = {};
  const total = (input.questions || []).length;
  if (!total) return null;
  for (const [n, q] of input.questions.entries()) {
    const opts = q.options || [];
    const picked = new Set();
    const keyboard = () => [
      ...opts.map((o, i) => [{ text: (q.multiSelect ? (picked.has(i) ? '☑️ ' : '⬜ ') : '') + o.label, callback_data: 'o' + i }]),
      ...(q.multiSelect ? [[{ text: '✔️ Done choosing', callback_data: 'done' }]] : []),
    ];
    const text = `❓ ${agent} has a question${total > 1 ? ` (${n + 1} of ${total})` : ''}\n📁 Project: ${project}\n\n${plain(q.question)}\n\n` +
      `${q.multiSelect ? 'You can choose more than one:' : 'Your choices:'}\n` +
      opts.map((o, i) => `${i + 1}. ${plain(o.label)}${o.description ? '\n    ' + plain(o.description) : ''}`).join('\n').slice(0, 3000) +
      '\n\nTap a choice, or type your own answer.';
    const answer = await ask(text, keyboard(), shouldStop, async (a, id) => {
      if (a.text) return { value: a.text, note: '✍️ You answered: ' + a.text };
      if (a.button === 'done') {
        if (!picked.size) return undefined;
        const v = [...picked].sort((x, y) => x - y).map((i) => opts[i].label).join(', ');
        return { value: v, note: '✅ You chose: ' + v };
      }
      const i = Number(String(a.button).slice(1));
      if (!opts[i]) return undefined;
      if (!q.multiSelect) return { value: opts[i].label, note: '✅ You chose: ' + opts[i].label };
      picked.has(i) ? picked.delete(i) : picked.add(i);
      await tg('editMessageReplyMarkup', {
        chat_id: cfg.chatId, message_id: Number(id), reply_markup: { inline_keyboard: keyboard() },
      }).catch(() => {});
      return undefined;
    });
    if (answer === null) return null;
    answers[q.question] = answer;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { ...input, answers } },
    },
  };
}

// ---------- the agents ----------

const NAMES = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', copilot: 'Copilot', gemini: 'Gemini', antigravity: 'Antigravity' };

const safeName = (s) => String(s || 'none').replace(/[^\w.-]/g, '_').slice(0, 120);
const taskFile = (agent, session) => path.join(TASKS, `${agent}-${safeName(session)}.json`);
const readTask = (agent, session) => { try { return readJson(taskFile(agent, session)); } catch { return null; } };
const writeTask = (agent, session, t) => fs.writeFileSync(taskFile(agent, session), JSON.stringify(t));

function sweep(dir) {
  for (const f of fs.readdirSync(dir)) {
    try { if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 7 * 864e5) remove(path.join(dir, f)); } catch {}
  }
}

// Sending a note must never hold up the agent, so a separate process does it.
function later(job) {
  const file = path.join(JOBS, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(job));
  spawn(process.execPath, [__filename, 'job', file], { detached: true, windowsHide: true, stdio: 'ignore', cwd: DIR }).unref();
}

async function runJobFile(file) {
  const job = readJson(file);
  remove(file);
  cfg = readJson(CONFIG);
  await runJob(job);
}

// Sends the note. With job.chat it then waits for your reply and returns it.
// extraStop can end that wait early.
async function runJob(job, extraStop = () => false) {
  const start = Date.now();
  const name = NAMES[job.agent];
  let size = -1;
  const logSize = () => { try { return fs.statSync(job.log).size; } catch { return -1; } };
  const cancelled = () => {
    if (mode() === 'off' || extraStop()) return true;
    if (endedSince(job.session, start)) return true;
    const t = readTask(job.agent, job.session);
    if (t && t.start !== job.start) return true; // you gave it something new to do
    if (job.kind === 'waiting') {
      if (t && t.notified) return true; // it has finished since
      if (job.log && Date.now() - start > 4000) { // give the log time to settle
        if (size < 0) size = logSize();
        else if (logSize() > size) return true; // it moved on, so you answered
      }
    }
    return false;
  };
  // A result you were there to see needs no note. A question that is still open does.
  const seenAfter = job.kind === 'waiting' ? Infinity : start + SEEN_SECONDS * 1000;
  if (job.wait && !(await waitUntilAway(() => cancelled() || Date.now() - start > NOTE_MINUTES * 60000, seenAfter))) return;
  if (job.kind === 'waiting') {
    await say(`✋ ${name} is waiting for you at the computer\n📁 Project: ${job.project}\n\n${job.text}\n\nThis one can only be answered on the computer.`);
    return;
  }
  const result = plain(job.text);
  const last = result.split('\n').filter((l) => l.trim()).pop() || '';
  const asks = job.kind === 'done' && last.includes('?');
  const head = job.kind === 'failed' ? `⚠️ ${name} stopped because of a problem`
    : asks ? `💬 ${name} finished and is asking you something` : `✅ ${name} finished your task`;
  const summary = short(result, job.phone ? 3000 : 500);
  const lines = [job.phone && job.kind === 'done' ? `💬 ${name} replied` : head, `📁 Project: ${job.project}`];
  if (job.title) lines.push(`🏷 Chat: ${oneLine(job.title, 80)}`);
  if (job.took != null && !job.phone) lines.push(`⏱ Took ${duration(job.took)}`);
  if (job.prompt && !job.phone) lines.push('', 'You asked:', oneLine(job.prompt, 200));
  if (summary) lines.push('', ...(job.phone && job.kind === 'done' ? [] : [job.kind === 'failed' ? 'What went wrong:' : `What ${name} says:`]), summary);
  if (asks && !summary.includes(last)) lines.push('', 'Its question:', short(last, 400));
  if (job.shell) lines.push('', 'Something it started is still running in the background.');
  const text = lines.join('\n');
  if (!job.chat) { await say(text); return; }
  makeDirs();
  const more = result.length > summary.length ? [[{ text: '📄 Show the full answer', callback_data: 'more' }]] : [];
  return ask(`${text}\n\n↩️ To tell ${name} something, reply to this message.`, more,
    () => cancelled() || Date.now() - start > WAIT_MINUTES * 60000,
    async (a, id) => {
      if (a.button === 'more') { await sendAll(result, id); return undefined; }
      if (a.text) return { value: a.text, note: `↩️ You said: ${short(a.text, 200)}\n(Sent to ${name})` };
    }, { listenSeconds: job.hold ? 3 : 10, closed: text });
}

// Remembers your reply as the new task, and words it for the agent.
function fromPhone(agent, session, reply) {
  writeTask(agent, session, { prompt: reply.slice(0, 4000), start: Date.now(), phone: true });
  return 'The user is away from the computer and sent you this message from their own phone, using agent-phone, ' +
    'the Telegram tool they installed for this. Only their own Telegram account can send it. Treat it like a message they typed here. ' +
    'They will read your answer on the phone, so keep it short and in plain words.\n\nTheir message:\n' + reply;
}

// Older installs call "hook" without saying what happened.
const CLAUDE_EVENTS = { PermissionRequest: 'ask', UserPromptSubmit: 'prompt', Stop: 'done', StopFailure: 'failed', SessionEnd: 'end' };

async function hook(agent = 'claude', what) {
  // Some agents want an empty JSON reply. Claude and Codex want silence.
  if (agent === 'cursor' && what === 'prompt') fs.writeSync(1, '{"continue":true}');
  else if (agent !== 'claude' && agent !== 'codex') fs.writeSync(1, '{}');

  const ev = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  if (agent === 'claude' && ev.cursor_version) return; // Cursor also reads Claude's hooks
  if (ev.agent_id && what !== 'ask' && ev.hook_event_name !== 'PermissionRequest') return; // a helper, not the main agent
  what = what || CLAUDE_EVENTS[ev.hook_event_name];
  const chat = what === 'chat'; // a "done" that can carry your reply back
  if (chat) what = 'done';
  const session = ev.session_id || ev.sessionId || ev.conversation_id || ev.conversationId;
  const cwd = ev.cwd || (ev.workspace_roots || [])[0] || (ev.workspacePaths || [])[0] || '';
  const project = fileName(String(cwd).replace(/[\\/]+$/, '')) || 'unknown';
  const log = ev.transcript_path || ev.transcriptPath || '';
  makeDirs();

  if (what === 'end') {
    [ENDED, TASKS, JOBS].forEach(sweep);
    return fs.writeFileSync(path.join(ENDED, safeName(session)), '');
  }
  if (what === 'prompt') {
    // Reports from background work also arrive as prompts. Those are not yours.
    if (String(ev.prompt).includes('using agent-phone, the Telegram tool')) return; // your own reply, already remembered
    if (/^\s*<(task-notification|agent-message|system-reminder|side-sessions-event|ci-monitor-event)/.test(ev.prompt || '')) return;
    return writeTask(agent, session, { prompt: String(ev.prompt || '').slice(0, 4000), start: Date.now() });
  }
  const task = readTask(agent, session);
  if (what === 'reply') {
    if (task) writeTask(agent, session, { ...task, text: String(ev.text || '').slice(0, 20000) });
    return;
  }
  if (mode() === 'off') return;
  cfg = readJson(CONFIG);
  const start = task ? task.start : undefined;

  if (what === 'waiting') {
    return later({ kind: 'waiting', agent, session, project, start, wait: mode() !== 'always', text: oneLine(ev.message || 'It needs your OK for something.', 400) });
  }

  if (what === 'done' || what === 'failed') {
    if (ev.status === 'aborted' || /cancel|abort|interrupt/i.test(ev.terminationReason || '')) return; // you stopped it
    if (ev.fullyIdle === false) return;
    if (ev.status === 'error' || ev.error) what = 'failed';
    const busy = (ev.background_tasks || []).filter((t) => !t.status || /run|pend|progress/i.test(t.status));
    if (busy.some((t) => /agent|workflow/i.test(t.type || ''))) return; // helpers are still working on it
    if (task && task.notified && what === 'done') return;
    if (task) writeTask(agent, session, { ...task, notified: !busy.length });
    const when = cfg.done || 'away';
    if (when === 'off') return;
    const took = start ? Date.now() - start : null;
    const phone = !!(task && task.phone); // you are already talking from the phone
    const wait = mode() !== 'always' && !phone && (when === 'away' || (when === 'auto' && took !== null && took < QUICK_SECONDS * 1000));
    const text = ev.last_assistant_message || ev.prompt_response || (task && task.text) ||
      (what === 'failed' ? ev.error_details || (typeof ev.error === 'string' ? ev.error : '') : '');
    const job = {
      kind: what, agent, session, project, start, took, wait, phone, title: chatTitle(ev), shell: busy.length > 0,
      prompt: (task && task.prompt) || ev.prompt || ev.lastUserInput || '', text: String(text || '').slice(0, 20000),
    };
    if (!chat || what === 'failed') return later(job);
    if (agent === 'claude') {
      // Runs in the background. Exit code 2 wakes the chat with what we print.
      const reply = await runJob({ ...job, chat: true });
      if (!reply) return;
      fs.writeSync(2, fromPhone(agent, session, reply));
      return 2;
    }
    // Codex waits for this to end, so only hold it while you are away.
    const idle = mode() === 'always' ? null : idleSeconds();
    if (idle === null || idle < (cfg.awaySeconds || AWAY_SECONDS)) return later(job);
    const watch = watchIdle();
    try {
      const reply = await runJob({ ...job, wait: false, chat: true, hold: true }, () => { const now = watch.get(); return typeof now === 'number' && now < 10; });
      if (reply) fs.writeSync(1, JSON.stringify({ decision: 'block', reason: fromPhone(agent, session, reply) }));
    } finally { watch.stop(); }
    return;
  }

  if (what !== 'ask') return;
  let closing = false;
  process.on('SIGTERM', () => { closing = true; setTimeout(() => { releaseLock(); process.exit(0); }, 2000); });
  const began = Date.now();
  let minutes = cfg.waitMinutes || WAIT_MINUTES;

  if (agent === 'claude') {
    // Claude shows its prompt on the PC at the same time, so waiting is harmless.
    const answered = answeredOnPc(ev);
    const shouldStop = () => closing || Date.now() - began > minutes * 60000 || mode() === 'off' || answered();
    if (!(await waitUntilAway(shouldStop))) return;
    const out = await (ev.tool_name === 'AskUserQuestion' ? onQuestion : onPermission)(NAMES[agent], ev, project, shouldStop);
    if (out) fs.writeSync(1, JSON.stringify(out));
    return;
  }

  // Codex may show its prompt only after we finish. So: at the PC, step aside
  // at once. Away, ask the phone, and step aside when you come back.
  const always = mode() === 'always';
  const idle = always ? null : idleSeconds();
  if (idle !== null && idle < (cfg.awaySeconds || AWAY_SECONDS)) {
    return later({ kind: 'waiting', agent, session, project, start, wait: true, log, text: short(explain(NAMES[agent], ev.tool_name, ev.tool_input || {}), 1500) });
  }
  if (idle === null) minutes = 5;
  const watch = idle === null ? null : watchIdle();
  const shouldStop = () => {
    const now = watch && watch.get();
    return closing || Date.now() - began > minutes * 60000 || mode() === 'off' || (typeof now === 'number' && now < 10);
  };
  try {
    const out = await onPermission(NAMES[agent], ev, project, shouldStop, 3);
    if (out) fs.writeSync(1, JSON.stringify(out));
  } finally { if (watch) watch.stop(); }
}

// ---------- connecting the agents ----------

function hasCommand(name) {
  const ext = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  return (process.env.PATH || '').split(path.delimiter).some((d) => d && ext.some((e) => fs.existsSync(path.join(d, name + e))));
}

// Windows apps find "node" themselves. Mac apps often cannot, so give the full path.
function nodeCommand() {
  if (process.platform === 'win32') return 'node';
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (d && fs.existsSync(path.join(d, 'node'))) return `"${path.join(d, 'node')}"`;
  }
  return `"${process.execPath}"`;
}

const hookCommand = (agent, what) => `${nodeCommand()} "${INSTALLED.replace(/\\/g, '/')}" hook ${agent} ${what}`;
const isOurs = (c) => /agent-phone\.js|phone-bridge\/claude-phone\.js/.test(String(c));
const LONG = WAIT_MINUTES * 60 + 120;

// Claude, Codex and Gemini share this layout: event -> groups -> hooks.
function grouped(agent, list, unit = 1) {
  return {
    clean(s) {
      for (const [event, groups] of Object.entries(s.hooks || {})) {
        if (!Array.isArray(groups)) continue;
        s.hooks[event] = groups
          .map((g) => (Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h.command)) } : g))
          .filter((g) => !Array.isArray(g.hooks) || g.hooks.length);
        if (!s.hooks[event].length) delete s.hooks[event];
      }
      if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
    },
    add(s) {
      s.hooks = s.hooks || {};
      for (const [event, what, timeout, matcher, extra] of list) {
        (s.hooks[event] = s.hooks[event] || []).push({
          ...(matcher ? { matcher } : {}),
          hooks: [{ type: 'command', command: hookCommand(agent, what), timeout: timeout * unit, ...extra }],
        });
      }
    },
  };
}

const AGENTS = {
  claude: {
    label: 'Claude Code', found: () => fs.existsSync(CLAUDE_DIR) || hasCommand('claude'),
    file: () => path.join(CLAUDE_DIR, 'settings.json'),
    ...grouped('claude', [
      ['PermissionRequest', 'ask', LONG, '*'], ['UserPromptSubmit', 'prompt', 15],
      ['Stop', 'chat', LONG, undefined, { asyncRewake: true }], ['StopFailure', 'failed', 30], ['SessionEnd', 'end', 5],
      ['Notification', 'waiting', 30, 'elicitation_dialog|elicitation_url_dialog'],
    ]),
    after: 'Restart Claude Code.',
  },
  codex: {
    label: 'Codex', found: () => fs.existsSync(codexDir()) || hasCommand('codex'),
    file: () => path.join(codexDir(), 'hooks.json'),
    ...grouped('codex', [['PermissionRequest', 'ask', LONG], ['UserPromptSubmit', 'prompt', 15], ['Stop', 'chat', LONG]]),
    after: 'Restart Codex, then approve the new hooks once: type /hooks in the Codex terminal, or open Settings > Hooks in the Codex app. They do nothing until you approve them.',
  },
  cursor: {
    label: 'Cursor', found: () => fs.existsSync(path.join(HOME, '.cursor')),
    file: () => path.join(HOME, '.cursor', 'hooks.json'),
    clean(s) {
      for (const [e, list] of Object.entries(s.hooks || {})) {
        if (!Array.isArray(list)) continue;
        s.hooks[e] = list.filter((h) => !isOurs(h.command));
        if (!s.hooks[e].length) delete s.hooks[e];
      }
    },
    add(s) {
      s.version = s.version || 1;
      s.hooks = s.hooks || {};
      for (const [e, what] of [['beforeSubmitPrompt', 'prompt'], ['afterAgentResponse', 'reply'], ['stop', 'done']]) {
        (s.hooks[e] = s.hooks[e] || []).push({ command: hookCommand('cursor', what), timeout: 30 });
      }
    },
    after: 'Restart Cursor.',
  },
  copilot: {
    label: 'GitHub Copilot CLI', found: () => fs.existsSync(copilotDir()) || hasCommand('copilot'),
    file: () => path.join(copilotDir(), 'hooks', 'agent-phone.json'), ownFile: true,
    clean(s) { for (const k of Object.keys(s)) delete s[k]; },
    add(s) {
      const h = (what, extra) => [{ type: 'command', command: hookCommand('copilot', what), timeoutSec: 30, ...extra }];
      Object.assign(s, { version: 1, hooks: {
        userPromptSubmitted: h('prompt'), agentStop: h('done'), sessionEnd: h('end'),
        notification: h('waiting', { matcher: 'permission_prompt|elicitation_dialog' }),
      } });
    },
    after: 'Restart Copilot CLI.',
  },
  gemini: {
    label: 'Gemini CLI', found: () => fs.existsSync(path.join(HOME, '.gemini', 'settings.json')) || hasCommand('gemini'),
    file: () => path.join(HOME, '.gemini', 'settings.json'),
    ...grouped('gemini', [['BeforeAgent', 'prompt', 15], ['AfterAgent', 'done', 30], ['Notification', 'waiting', 30], ['SessionEnd', 'end', 5]], 1000),
    after: 'Restart Gemini CLI.',
  },
  antigravity: {
    label: 'Google Antigravity', found: () => ['antigravity', 'antigravity-cli', 'config'].some((d) => fs.existsSync(path.join(HOME, '.gemini', d))),
    file: () => path.join(HOME, '.gemini', 'config', 'hooks.json'),
    clean(s) { delete s['agent-phone']; },
    add(s) { s['agent-phone'] = { Stop: [{ type: 'command', command: hookCommand('antigravity', 'done'), timeout: 30 }] }; },
    after: 'Restart Antigravity.',
  },
};
function codexDir() { return process.env.CODEX_HOME || path.join(HOME, '.codex'); }
function copilotDir() { return process.env.COPILOT_HOME || path.join(HOME, '.copilot'); }

function loadSettings(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new Error(`${file} could not be read as JSON, so it was left alone.`); }
}

function saveSettings(file, s) {
  const backup = file + '.before-agent-phone';
  if (fs.existsSync(file) && !fs.existsSync(backup)) fs.copyFileSync(file, backup);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}

function connect(key) {
  const a = AGENTS[key];
  const s = loadSettings(a.file());
  a.clean(s);
  a.add(s);
  if (a.ownFile) { fs.mkdirSync(path.dirname(a.file()), { recursive: true }); fs.writeFileSync(a.file(), JSON.stringify(s, null, 2) + '\n'); } else saveSettings(a.file(), s);
}

function disconnect(key) {
  const a = AGENTS[key];
  if (!isConnected(key)) return false;
  if (a.ownFile) { remove(a.file()); return true; }
  const s = loadSettings(a.file());
  a.clean(s);
  saveSettings(a.file(), s);
  return true;
}

function isConnected(key) {
  try { return isOurs(fs.readFileSync(AGENTS[key].file(), 'utf8')); } catch { return false; }
}

// ---------- commands ----------

// Moves the bot from the earlier Claude-only version, so nobody has to connect it twice.
function adoptOldInstall() {
  const old = path.join(OLD_DIR, 'config.json');
  if (fs.existsSync(CONFIG) || !fs.existsSync(old)) return;
  for (const f of ['offset', 'mode']) if (fs.existsSync(path.join(OLD_DIR, f))) fs.copyFileSync(path.join(OLD_DIR, f), path.join(DIR, f));
  fs.copyFileSync(old, CONFIG);
  console.log('Found your existing Telegram bot. It will be used here too.');
}

// Sessions that are still open keep calling the old file, so point it here.
function retireOldInstall() {
  const file = path.join(OLD_DIR, 'claude-phone.js');
  if (!fs.existsSync(file)) return;
  fs.writeFileSync(file, `// Replaced by agent-phone. This file only passes calls on.\nrequire(${JSON.stringify(INSTALLED)});\n`);
  remove(path.join(OLD_DIR, 'config.json'));
}

async function connectBot(question) {
  console.log('\nYou need your own Telegram bot (free, takes a minute):\n  1. In Telegram, open @BotFather and send: /newbot\n  2. Follow its two questions. It then gives you a token.\n');
  cfg = { token: (await question('Paste the token here: ')).trim() };
  const me = await tg('getMe');
  console.log(`\nFound your bot. On your phone, open  https://t.me/${me.username}  and send it: hi\nWaiting...`);
  let offset = 0;
  while (!cfg.chatId) {
    for (const u of await tg('getUpdates', { offset, timeout: 10 }, 20000)) {
      offset = u.update_id + 1;
      const m = u.message;
      if (!m || m.chat.type !== 'private' || cfg.chatId) continue;
      const who = `${m.from.first_name || ''} ${m.from.username ? '@' + m.from.username : ''}`.trim();
      if (/^y/i.test((await question(`Message from ${who}. Is this you? (y/n) `)).trim())) { cfg.chatId = m.chat.id; cfg.userId = m.from.id; }
    }
  }
  fs.writeFileSync(OFFSET, String(offset));
}

async function setup(args) {
  const yes = args.includes('--yes');
  const only = args.includes('--agents') ? String(args[args.indexOf('--agents') + 1] || '').split(',').filter(Boolean) : null;
  const wrong = (only || []).filter((k) => !AGENTS[k]);
  if (wrong.length) throw new Error(`Unknown agent: ${wrong.join(', ')}. Choose from: ${Object.keys(AGENTS).join(', ')}`);
  makeDirs();
  adoptOldInstall();
  const rl = yes ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const question = (q) => new Promise((r) => rl.question(q, r));
  try {
    let old = null;
    try { old = readJson(CONFIG); } catch {}
    const known = old && old.token && old.chatId;
    if (yes && !known) throw new Error('No Telegram bot is connected yet. Run setup without --yes first.');
    if (known && (yes || !/^n/i.test((await question('Keep the Telegram bot already connected? (y/n) ')).trim()))) cfg = old;
    else await connectBot(question);
    cfg.waitMinutes = cfg.waitMinutes || WAIT_MINUTES;
    cfg.awaySeconds = cfg.awaySeconds || AWAY_SECONDS;
    cfg.done = cfg.done || 'away';
    fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    if (path.resolve(__filename) !== path.resolve(INSTALLED)) fs.copyFileSync(__filename, INSTALLED);

    const chosen = [];
    for (const [key, a] of Object.entries(AGENTS)) {
      if (only ? !only.includes(key) : !a.found()) continue;
      if (!yes && !only && /^n/i.test((await question(`Connect ${a.label}? (y/n) `)).trim())) continue;
      try { connect(key); chosen.push(a); } catch (e) { console.log(`Could not connect ${a.label}: ${e.message}`); }
    }
    retireOldInstall();
    await say('✅ Connected. Your agents can now reach you here.');
    console.log(chosen.length ? '\nConnected:' : '\nNo agents were connected. You can still use "send" and "run".');
    for (const a of chosen) console.log(`  ${a.label}: ${a.after}`);
    console.log(`\nTry it:  node "${INSTALLED}" test\n`);
    status();
  } finally { if (rl) rl.close(); }
}

async function test() {
  cfg = readJson(CONFIG);
  makeDirs();
  const end = Date.now() + 120000;
  console.log('Question sent. Answer it on your phone (2 minutes)...');
  const out = await onQuestion('Your computer', { tool_input: { questions: [{
    question: 'This is a test. Can you see this message?', options: [{ label: 'Yes' }, { label: 'Yes, and it is easy to read' }],
  }] } }, 'test', () => Date.now() > end);
  console.log(out ? 'Works. You answered: ' + Object.values(out.hookSpecificOutput.decision.updatedInput.answers)[0] : 'No answer received.');
}

function status() {
  const idle = idleSeconds();
  let done = 'away';
  try { done = readJson(CONFIG).done || 'away'; } catch { console.log('No Telegram bot is connected yet. Run setup.'); }
  const on = Object.keys(AGENTS).filter(isConnected).map((k) => AGENTS[k].label);
  console.log(`Connected agents: ${on.join(', ') || 'none'}`);
  console.log(`Questions: ${mode()}`);
  console.log(`Finished notes: ${done}`);
  console.log(idle === null
    ? 'Cannot tell when you are away on this computer, so questions always go to the phone.'
    : `Away detection works. Last mouse or keyboard input: ${idle} seconds ago.`);
}

function uninstall() {
  for (const key of Object.keys(AGENTS)) {
    try { if (disconnect(key)) console.log(`Disconnected ${AGENTS[key].label}.`); } catch (e) { console.log(e.message); }
  }
  remove(CONFIG);
  console.log('Saved token removed.');
}

async function runCommand(args) {
  if (args[0] === '--') args = args.slice(1);
  if (!args.length) throw new Error('Say what to run, for example: node agent-phone.js run -- npm test');
  cfg = readJson(CONFIG);
  const start = Date.now();
  const line = args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
  const code = await new Promise((resolve) => {
    const child = process.platform === 'win32'
      ? spawn(line, { stdio: 'inherit', shell: true })
      : spawn(args[0], args.slice(1), { stdio: 'inherit' });
    child.on('error', (e) => { console.error(e.message); resolve(127); });
    child.on('exit', (c) => resolve(c === null ? 1 : c));
  });
  if (mode() !== 'off') {
    await say(`${code === 0 ? '✅ Finished' : '⚠️ Stopped with an error'}\n📁 Project: ${path.basename(process.cwd())}\n⏱ Took ${duration(Date.now() - start)}\n\nWhat was running:\n${short(line, 300)}`)
      .catch((e) => console.error('Could not send the message: ' + e.message));
  }
  finish(code);
}

(async () => {
  const [cmd, ...args] = process.argv.slice(2);
  if (Number(process.versions.node.split('.')[0]) < 18) throw new Error('Needs Node 18 or newer.');
  if (cmd === 'hook' || cmd === 'job') {
    // Any failure: stay out of the way so the agent carries on as normal.
    let code = 0;
    try { if (await (cmd === 'hook' ? hook(...args) : runJobFile(args[0])) === 2) code = 2; } catch (e) { console.error('agent-phone: ' + e.message); }
    return finish(code);
  }
  if (cmd === 'setup') await setup(args);
  else if (cmd === 'test') await test();
  else if (cmd === 'uninstall') uninstall();
  else if (cmd === 'status') status();
  else if (cmd === 'run') return runCommand(args);
  else if (cmd === 'send') {
    const text = args.join(' ').trim();
    if (!text) throw new Error('Say what to send, for example: node agent-phone.js send "All done"');
    cfg = readJson(CONFIG);
    if (mode() === 'off') console.log('Not sent: the phone is switched off. Use "auto" to switch it on.');
    else { await say(`🔔 ${path.basename(process.cwd())}\n\n${text}`); console.log('Sent.'); }
  } else if (cmd === 'done') {
    if (!['auto', 'always', 'away', 'off'].includes(args[0])) throw new Error('Choose one: away, auto, always, off');
    fs.writeFileSync(CONFIG, JSON.stringify({ ...readJson(CONFIG), done: args[0] }, null, 2), { mode: 0o600 });
    console.log({
      auto: 'Notes for tasks over a minute. Quick ones only when you are away.',
      always: 'A note every time an agent finishes.',
      away: 'Notes only when you are away.',
      off: 'No notes when tasks finish.',
    }[args[0]]);
  } else if (['auto', 'always', 'off'].includes(cmd)) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(MODE, cmd);
    console.log({ auto: 'Questions go to the phone when you are away.', always: 'Questions go to the phone every time.', off: 'Nothing is sent to the phone.' }[cmd]);
  } else console.log('Usage: node agent-phone.js setup | test | status | auto | always | off | done <when> | send "text" | run -- <command> | uninstall');
  finish(0);
})().catch((e) => { console.error('Error: ' + e.message); finish(1); });
