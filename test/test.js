// Run with: node test/test.js
// Uses a pretend Telegram and temporary folders. Your real setup is not touched.
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'agent-phone.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ME = 42;

async function world({ idle = 9999, quick, seen, config = {}, bot = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-phone-test-'));
  const dir = path.join(home, '.agent-phone');
  fs.mkdirSync(dir);
  const idleFile = path.join(home, 'idle');
  fs.writeFileSync(idleFile, String(idle));
  if (bot) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ token: 'T', chatId: ME, userId: ME, ...config }));
  const calls = [];
  const updates = [];
  let nextId = 100;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const method = req.url.split('/').pop();
      const b = JSON.parse(body || '{}');
      let result = true;
      if (method === 'getUpdates') {
        for (let i = 0; i < 5 && !updates.some((u) => u.update_id >= (b.offset || 0)); i++) await sleep(40);
        result = updates.filter((u) => u.update_id >= (b.offset || 0));
      } else {
        if (method === 'sendMessage') result = { message_id: nextId++, date: Math.floor(Date.now() / 1000) };
        calls.push({ method, ...b, id: result.message_id });
      }
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, AGENT_PHONE_API: `http://127.0.0.1:${server.address().port}`, AGENT_PHONE_FAKE_IDLE: idleFile,
  };
  if (quick) env.AGENT_PHONE_QUICK = String(quick);
  if (seen) env.AGENT_PHONE_SEEN = String(seen);
  for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'AGENT_PHONE_HOME']) delete env[k];
  let up = 1;
  const w = {
    home, dir, calls, idle: (n) => fs.writeFileSync(idleFile, String(n)),
    sent: () => calls.filter((c) => c.method === 'sendMessage'),
    start(args, input, file = SCRIPT) {
      const child = spawn(process.execPath, [file, ...args], { env, cwd: home });
      const out = { child, stdout: '', stderr: '' };
      child.stdout.on('data', (d) => { out.stdout += d; });
      child.stderr.on('data', (d) => { out.stderr += d; });
      child.stdin.end(input === undefined ? '' : JSON.stringify(input));
      out.done = new Promise((r) => child.on('close', (code) => { out.code = code; if (code === null || code > 200) w.crashed = `exit code ${code}: ${args.join(' ')}`; r(out); }));
      return out;
    },
    run: (...a) => w.start(...a).done,
    async message(n = 1, ms = 8000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (w.sent().length >= n) return w.sent()[n - 1];
      throw new Error(`expected ${n} messages, got ${w.sent().length}`);
    },
    tap: (id, data) => updates.push({ update_id: up++, callback_query: { id: 'q', from: { id: ME }, data, message: { message_id: id } } }),
    type: (text, date = Date.now() / 1000 + 1, from = ME, replyTo) => updates.push({ update_id: up++, message: { ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}), text, date: Math.floor(date), from: { id: from }, chat: { id: ME } } }),
    close() { server.closeAllConnections(); server.close(); try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} },
  };
  return w;
}

const base = { session_id: 's1', cwd: '/work/my shop' };
const bash = { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build', description: 'Clean old files' } };
const tests = {
  async 'permission: yes'(w) {
    const h = w.start(['hook', 'claude', 'ask'], bash);
    const m = await w.message();
    assert.match(m.text, /Claude needs your OK[\s\S]*my shop[\s\S]*Clean old files[\s\S]*may delete[\s\S]*rm -rf build/);
    w.tap(m.id, 'yes');
    const out = JSON.parse((await h.done).stdout);
    assert.deepStrictEqual(out, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  },
  async 'permission: details, then a typed no'(w) {
    const long = 'echo ' + 'x'.repeat(5000);
    const h = w.start(['hook', 'claude', 'ask'], { ...bash, tool_input: { command: long } });
    const m = await w.message();
    assert.match(m.text, /more characters/);
    w.tap(m.id, 'more');
    await w.message(3);
    assert.strictEqual(w.sent().slice(1).map((c) => c.text).join(''), long);
    w.type('use yarn');
    const d = JSON.parse((await h.done).stdout).hookSpecificOutput.decision;
    assert.strictEqual(d.behavior, 'deny');
    assert.match(d.message, /use yarn/);
  },
  async 'strangers and old messages are ignored'(w) {
    w.type('old text', Date.now() / 1000 - 500);
    const h = w.start(['hook', 'claude', 'ask'], bash);
    const m = await w.message();
    w.type('hello', undefined, 999);
    await sleep(800);
    assert.strictEqual(h.code, undefined);
    w.tap(m.id, 'no');
    assert.match((await h.done).stdout, /"deny"/);
  },
  async 'question with several choices'(w) {
    const h = w.start(['hook', 'claude', 'ask'], { ...base, tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which **colour**?', multiSelect: true, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] }] } });
    const m = await w.message();
    assert.match(m.text, /Which colour\?/);
    w.tap(m.id, 'o0'); w.tap(m.id, 'o1'); w.tap(m.id, 'done');
    const d = JSON.parse((await h.done).stdout).hookSpecificOutput.decision;
    assert.deepStrictEqual(d.updatedInput.answers, { 'Which **colour**?': 'Red, Blue' });
  },
  async 'finished note'(w) {
    const p = await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'Build the login page' });
    assert.strictEqual(p.stdout, '');
    const d = await w.run(['hook', 'claude', 'done'], { ...base, last_assistant_message: '## Done\n\n**Login** page is `ready`.\n\n```js\nsecret()\n```' });
    assert.strictEqual(d.stdout, '');
    const m = await w.message();
    assert.match(m.text, /Claude finished your task[\s\S]*my shop[\s\S]*Build the login page[\s\S]*Login page is ready\./);
    assert.doesNotMatch(m.text, /[*`#]|secret/);
    await w.run(['hook', 'claude', 'done'], { ...base, last_assistant_message: 'again' });
    await sleep(700);
    assert.strictEqual(w.sent().length, 1);
  },
  'quick task at the PC waits until you leave': [{ idle: 1 }, async (w) => {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'hi' });
    await w.run(['hook', 'claude', 'done'], { ...base, last_assistant_message: 'Which one?' });
    await sleep(900);
    assert.strictEqual(w.sent().length, 0);
    w.idle(500);
    assert.match((await w.message()).text, /asking you something/);
  }],
  'quick task at the PC: a new prompt cancels the note': [{ idle: 1 }, async (w) => {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'hi' });
    await w.run(['hook', 'claude', 'done'], { ...base, last_assistant_message: 'x' });
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'next' });
    await sleep(700);
    w.idle(500);
    await sleep(900);
    assert.strictEqual(w.sent().length, 0);
  }],
  'still using the PC after it finished: no note later': [{ idle: 0, seen: 0.3 }, async (w) => {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'hi' });
    const h = w.start(['hook', 'claude', 'chat'], { ...base, last_assistant_message: 'Done.' });
    await w.run(['hook', 'codex', 'done'], { ...base, session_id: 's2', last_assistant_message: 'Done.' });
    await sleep(1500);
    w.idle(500);
    await sleep(900);
    assert.strictEqual(w.sent().length, 0);
    assert.strictEqual((await h.done).code, 0);
  }],
  'an open question still alerts, even if you kept using the PC': [{ idle: 0, seen: 0.3 }, async (w) => {
    await w.run(['hook', 'codex', 'ask'], bash);
    await sleep(1200);
    w.idle(500);
    assert.match((await w.message()).text, /waiting for you/);
  }],
  '"done auto": long task at the PC sends a note at once': [{ idle: 1, quick: 0.2, config: { done: 'auto' } }, async (w) => {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'big job' });
    await sleep(300);
    await w.run(['hook', 'claude', 'done'], { ...base, last_assistant_message: 'ok.' });
    await w.message();
  }],
  'by default, a long task at the PC also waits until you leave': [{ idle: 1, quick: 0.2 }, async (w) => {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'big job' });
    await sleep(300);
    await w.run(['hook', 'claude', 'done'], { ...base, last_assistant_message: 'ok.' });
    await sleep(900);
    assert.strictEqual(w.sent().length, 0);
    w.idle(500);
    await w.message();
  }],
  async 'no note while helpers are still working'(w) {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'x' });
    await w.run(['hook', 'claude', 'done'], { ...base, background_tasks: [{ type: 'subagent', status: 'running' }] });
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: '<task-notification>..' });
    await sleep(600);
    assert.strictEqual(w.sent().length, 0);
    await w.run(['hook', 'claude', 'done'], { ...base, background_tasks: [], last_assistant_message: 'All done.' });
    assert.match((await w.message()).text, /You asked:\nx\n/);
  },
  async 'a crash is reported'(w) {
    await w.run(['hook', 'claude', 'failed'], { ...base, error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' });
    assert.match((await w.message()).text, /stopped because of a problem[\s\S]*Rate limit/);
  },
  async 'codex: away, answered on the phone'(w) {
    const h = w.start(['hook', 'codex', 'ask'], { ...bash, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: src/a.js\n@@\n*** Delete File: b.txt\n*** End Patch' } });
    const m = await w.message();
    assert.match(m.text, /Codex wants to change files:\n• change src\/a\.js\n• DELETE b\.txt/);
    w.tap(m.id, 'yes');
    assert.match((await h.done).stdout, /"allow"/);
  },
  async 'codex: coming back to the PC hands the prompt back'(w) {
    const h = w.start(['hook', 'codex', 'ask'], bash);
    await w.message();
    w.idle(1);
    assert.strictEqual((await h.done).stdout, '');
  },
  'codex: at the PC it steps aside, then alerts when you leave': [{ idle: 1 }, async (w) => {
    const h = await w.run(['hook', 'codex', 'ask'], bash);
    assert.strictEqual(h.stdout, '');
    w.idle(500);
    assert.match((await w.message()).text, /Codex is waiting for you at the computer/);
  }],
  async 'claude: reply to a finished note, then a short chat'(w) {
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'Build it' });
    const h = w.start(['hook', 'claude', 'chat'], { ...base, last_assistant_message: 'Built. ' + 'More text here. '.repeat(60) });
    const m = await w.message();
    assert.match(m.text, /reply to this message/);
    w.tap(m.id, 'more');
    await w.message(2);
    w.type('Make the button blue');
    const out = await h.done;
    assert.strictEqual(out.code, 2);
    assert.match(out.stderr, /sent you this message from their own phone[\s\S]*Make the button blue$/);
    w.idle(1); // talking from the phone: answers come at once, even if the PC is in use
    const h2 = w.start(['hook', 'claude', 'chat'], { ...base, stop_hook_active: true, last_assistant_message: 'It is blue now.' });
    assert.match((await w.message(3)).text, /^💬 Claude replied[\s\S]*It is blue now/);
    await w.run(['hook', 'claude', 'prompt'], { ...base, prompt: 'typed on the PC' });
    const end = await h2.done;
    assert.strictEqual(end.code, 0);
    assert.strictEqual(end.stderr, '');
    assert.doesNotMatch(w.calls.filter((c) => c.method === 'editMessageText').pop().text, /reply to this message/);
  },
  async 'two open chats: replies go to the right one'(w) {
    const a = w.start(['hook', 'claude', 'chat'], { ...base, session_id: 'A', last_assistant_message: 'a' });
    const ma = await w.message(1);
    const b = w.start(['hook', 'claude', 'chat'], { ...base, session_id: 'B', last_assistant_message: 'b' });
    await w.message(2);
    await sleep(300);
    w.type('which?');
    assert.match((await w.message(3)).text, /use Reply/);
    w.type('for A', undefined, ME, ma.id);
    assert.match((await a.done).stderr, /for A$/);
    assert.strictEqual(b.code, undefined);
    await w.run(['hook', 'claude', 'end'], { ...base, session_id: 'B' });
    assert.strictEqual((await b.done).code, 0);
  },
  async 'codex: reply while away'(w) {
    const h = w.start(['hook', 'codex', 'chat'], { ...base, last_assistant_message: 'ok' });
    await w.message();
    w.type('now add tests');
    const o = JSON.parse((await h.done).stdout);
    assert.strictEqual(o.decision, 'block');
    assert.match(o.reason, /now add tests$/);
  },
  async 'codex: coming back ends the wait'(w) {
    const h = w.start(['hook', 'codex', 'chat'], { ...base, last_assistant_message: 'ok' });
    await w.message();
    w.idle(1);
    const o = await h.done;
    assert.strictEqual(o.stdout, '');
    assert.strictEqual(o.code, 0);
  },
  async 'cursor, gemini, copilot and antigravity notes'(w) {
    const c = { conversation_id: 'c', workspace_roots: ['/x/blog'] };
    const p = await w.run(['hook', 'cursor', 'prompt'], { ...c, prompt: 'Fix menu' });
    assert.deepStrictEqual(JSON.parse(p.stdout), { continue: true });
    await w.run(['hook', 'cursor', 'reply'], { ...c, text: 'Menu fixed.' });
    await w.run(['hook', 'cursor', 'done'], { ...c, status: 'aborted' });
    await w.run(['hook', 'cursor', 'done'], { ...c, status: 'completed' });
    assert.match((await w.message(1)).text, /Cursor finished[\s\S]*blog[\s\S]*Fix menu[\s\S]*Menu fixed/);
    const g = await w.run(['hook', 'gemini', 'done'], { ...base, prompt: 'P', prompt_response: 'R' });
    assert.strictEqual(g.stdout, '{}');
    assert.match((await w.message(2)).text, /Gemini finished/);
    await w.run(['hook', 'copilot', 'done'], { sessionId: 'z', cwd: 'C:\\code\\app', stopReason: 'end_turn' });
    assert.match((await w.message(3)).text, /Copilot finished[\s\S]*Project: app/);
    await w.run(['hook', 'antigravity', 'done'], { conversationId: 'a', workspacePaths: ['/q/site'], lastUserInput: 'Hello', fullyIdle: true, terminationReason: 'done' });
    assert.match((await w.message(4)).text, /Antigravity finished[\s\S]*site[\s\S]*Hello/);
  },
  async 'setup, keeping other settings, then uninstall'(w) {
    const put = (f, o) => { const p = path.join(w.home, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); return p; };
    const read = (f) => JSON.parse(fs.readFileSync(path.join(w.home, f), 'utf8'));
    const mine = { hooks: [{ type: 'command', command: 'my-own-hook' }] };
    const before = {
      '.claude/settings.json': { theme: 'dark', hooks: { Stop: [mine] } }, '.codex/hooks.json': { description: 'd', hooks: { Stop: [mine] } },
      '.cursor/hooks.json': { version: 1, hooks: { stop: [{ command: 'x' }] } }, '.gemini/settings.json': { ui: 1, hooks: { AfterAgent: [mine] } },
      '.gemini/config/hooks.json': { other: { Stop: [] } },
    };
    for (const [f, o] of Object.entries(before)) put(f, o);
    const args = ['setup', '--yes', '--agents', 'claude,codex,cursor,copilot,gemini,antigravity'];
    for (let i = 0; i < 2; i++) { const r = await w.run(args); assert.strictEqual(r.code, 0, r.stderr); }
    assert.strictEqual(read('.claude/settings.json').hooks.Stop.length, 2);
    assert.strictEqual(read('.claude/settings.json').theme, 'dark');
    assert.strictEqual(read('.codex/hooks.json').hooks.Stop.length, 2);
    assert.strictEqual(read('.cursor/hooks.json').hooks.stop.length, 2);
    assert.strictEqual(read('.gemini/settings.json').hooks.AfterAgent[1].hooks[0].timeout, 30000);
    assert.strictEqual(read('.gemini/config/hooks.json')['agent-phone'].Stop.length, 1);
    assert.ok(read('.copilot/hooks/agent-phone.json').hooks.agentStop);
    assert.strictEqual((await w.run(['uninstall'])).code, 0);
    for (const [f, o] of Object.entries(before)) assert.deepStrictEqual(read(f), o, f);
    assert.ok(!fs.existsSync(path.join(w.dir, 'config.json')));
  },
  async 'a settings file it cannot read is left alone'(w) {
    const f = path.join(w.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(f)); fs.writeFileSync(f, '{ broken');
    assert.match((await w.run(['setup', '--yes', '--agents', 'claude'])).stdout, /Could not connect Claude Code/);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '{ broken');
  },
  'moving from the Claude-only version': [{ bot: false }, async (w) => {
    const old = path.join(w.home, '.claude', 'phone-bridge');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'config.json'), JSON.stringify({ token: 'T', chatId: ME, userId: ME }));
    fs.writeFileSync(path.join(old, 'claude-phone.js'), 'old');
    fs.writeFileSync(path.join(w.home, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionEnd: [{ matcher: '*', hooks: [{ type: 'command', command: 'node "C:/x/.claude/phone-bridge/claude-phone.js" hook' }] }] } }));
    const r = await w.run(['setup', '--yes', '--agents', 'claude']);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.doesNotMatch(fs.readFileSync(path.join(w.home, '.claude', 'settings.json'), 'utf8'), /phone-bridge/);
    // A session opened before the move still calls the old file.
    const h = w.start(['hook'], bash, path.join(old, 'claude-phone.js'));
    const m = await w.message(2);
    w.tap(m.id, 'yes');
    assert.match((await h.done).stdout, /"allow"/);
  }],
  async 'run and send'(w) {
    const r = await w.run(['run', '--', process.execPath, '-e', 'process.exit(3)']);
    assert.strictEqual(r.code, 3);
    assert.match((await w.message(1)).text, /Stopped with an error/);
    await w.run(['send', 'Backup', 'ready']);
    assert.match((await w.message(2)).text, /Backup ready/);
    await w.run(['off']);
    await w.run(['send', 'x']);
    assert.strictEqual((await w.run(['hook', 'claude', 'ask'], bash)).stdout, '');
    assert.strictEqual(w.sent().length, 2);
  },
};

(async () => {
  let failed = 0;
  const jobs = Object.entries(tests);
  const worker = async () => {
    for (let job; (job = jobs.shift());) {
      const [name, t] = job;
      const [opts, fn] = Array.isArray(t) ? t : [{}, t];
      const w = await world(opts);
      try { await fn(w); assert.ok(!w.crashed, w.crashed); console.log('ok    ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.stack}`); } finally { w.close(); }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  console.log(failed ? `\n${failed} failed` : '\nAll passed');
  process.exit(failed ? 1 : 0);
})();
