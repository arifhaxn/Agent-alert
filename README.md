# agent-phone

Your AI coding agents, on your phone, through Telegram.

- **Task finished?** You get a short note saying what was done.
- **The agent needs your OK?** With Claude Code and Codex, you can tap Yes or No on your phone.
- **Want to say something back?** With Claude Code and Codex, reply to the note. Your message goes into the same chat, and the answer comes back to your phone.
- **It stopped because of a problem?** Where the agent reports it, you hear about that too.

It is one file, with nothing to install except Node.js. Messages are written in plain language, for example:

```
✅ Claude finished your task
📁 Project: my-shop
⏱ Took 12 minutes

You asked:
Add a login page

What Claude says:
The login page is ready. You can sign in with email or Google.
```

## What works with which agent

| Agent | Finished note | Agent is waiting | Answer from the phone | Chat from the phone |
|---|---|---|---|---|
| Claude Code (terminal, desktop app) | ✅ | ✅ | ✅ | ✅ |
| Codex (on your computer) | ✅ | ✅ | ✅ Yes / No | ✅ |
| Cursor | ✅ | – | – | – |
| GitHub Copilot CLI | ✅ | ✅ | – | – |
| Gemini CLI | ✅ | ✅ | – | – |
| Google Antigravity | ✅ | – | – | – |
| Any other agent or script | ✅ with [one extra step](#any-other-agent) | – | – | – |

**Tested so far:** Claude Code on Windows is the only one tried in the real app. The others follow each tool's published documentation and pass tests with simulated events, but have not been tried in the real apps yet. Mac and Linux have not been tried either. If something does not work, please open an issue.

It works with agents that run **on your computer**. It cannot reach websites such as chatgpt.com or claude.ai, or agents that run in the cloud.

## Set it up (about 5 minutes)

**1. Install Node.js** (version 18 or newer) from [nodejs.org](https://nodejs.org), if you do not have it.

**2. Download `agent-phone.js`** from this page.

**3. Open a terminal in the folder where you saved it** and run:

```
node agent-phone.js setup
```

It walks you through the rest:

1. In Telegram, open **@BotFather**, send `/newbot`, and follow its questions. It gives you a token.
2. Paste the token into the terminal.
3. Send `hi` to your new bot from your phone, and type `y` in the terminal.
4. Choose which agents to connect.

**4. Restart your agents.**

**Using Codex?** One more step: Codex ignores new hooks until you approve them. Type `/hooks` in the Codex terminal, or open **Settings > Hooks** in the Codex app.

**5. Test it:**

```
node agent-phone.js test
```

Everyone needs their own bot. Do not share your token: anyone who has it can control your bot.

## How it behaves

- **Questions** go to your phone after 2 minutes without mouse or keyboard input.
- **Finished notes** arrive only when you are away from the computer. If you keep using the mouse or keyboard for more than 10 seconds after a task ends, agent-phone assumes you saw the result and sends no note, even if you were in another window. You can [change this](#commands).
- **Nothing is ever approved without your answer.** If you do not answer, the agent keeps waiting or asks on the computer.
- To say no and explain why, just type a message instead of tapping a button.
- If several chats or questions are open, use Telegram's **Reply** on the message you mean.
- **Codex:** while your phone has the question, the computer may not show it. Touch the mouse and it moves back to the computer.
- **Chatting from your phone:** reply to a finished note to ask something or give more work. The chat listens for up to 8 hours, until you type in it on the computer or close it. You can continue chats that sent you a note, but not start new ones.
- **Codex, chatting:** Codex looks busy on the computer while it waits for your reply. Touch the mouse and it is free again.
- Your computer must be awake and online.

## Commands

Setup copies the file into a folder named `.agent-phone` in your user folder. After that you can run these from the folder where you downloaded it:

| Command | What it does |
|---|---|
| `node agent-phone.js auto` | Questions reach your phone only when you are away (default) |
| `node agent-phone.js always` | Questions reach your phone every time |
| `node agent-phone.js off` | Nothing is sent to your phone |
| `node agent-phone.js done away` | Finished notes only when you are away (default) |
| `node agent-phone.js done auto` | Also a note for every task over a minute, even while you are at the computer |
| `node agent-phone.js done always` | A note every time, even for quick replies |
| `node agent-phone.js done off` | No finished notes |
| `node agent-phone.js status` | Shows what is connected |
| `node agent-phone.js setup` | Run again to add agents or update to a newer file |
| `node agent-phone.js uninstall` | Disconnects everything and removes your token |

## Any other agent

**If the agent can run commands** (Windsurf, OpenCode, Cline and most others), add this to its rules or instructions file, often called `AGENTS.md`:

```
When you finish a task, run this command, with one plain sentence about what you did:
node ~/.agent-phone/agent-phone.js send "What you did"
```

On Windows, write the full path instead of `~`, for example `C:/Users/YourName/.agent-phone/agent-phone.js`. This depends on the agent following its instructions, so it is less certain than the agents in the table.

**For any command that ends by itself**, put `run --` in front of it:

```
node agent-phone.js run -- npm test
```

You get a message when it ends, including whether it failed.

## Privacy

- Messages go through Telegram. They can include your prompts, commands, file names and parts of files. Do not use this for work that must not leave your computer.
- Your token is stored on your computer in `.agent-phone/config.json` in your user folder. Never upload that file.
- Only your own Telegram account can answer. Messages from anyone else are ignored.
- Anyone who can open your Telegram can give your agents work, so keep your phone locked.

## If something does not work

- **Nothing arrives:** run `status`, then `test`. If the test works, restart the agent.
- **Codex sends nothing:** approve the hooks (see above). After updating agent-phone, Codex may ask you to approve them again.
- **`claude -p` sends no note:** Claude closes background helpers when such a run ends. Use `run --` in front of it instead.
- **Mac:** away detection is built in. **Linux:** install `xprintidle`, otherwise questions always go to the phone.
- **Restore your settings:** setup keeps a copy of each existing settings file, ending in `.before-agent-phone`.

## For developers

```
node test/test.js
```

The tests use a pretend Telegram and temporary folders, so your real setup is not touched.
