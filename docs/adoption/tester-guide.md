# Try ATP: outside tester guide

ATP checks what an AI agent wants to do before it does it, and keeps a signed record of each decision. This takes about 15 minutes on your own machine. You need Node.js 20 or newer, npm and Git, on macOS or Linux. Nothing here needs an account, an API key or a hosted service.

Copy each block whole. The lines are joined with `&&`, so if one fails, the rest don't run. When that happens, stop there and tell us. That's the most useful thing you can send.

## 1. See it work (about 2 minutes)

```bash
cd ~ &&
git clone https://github.com/agent-trust-protocol/atp-core.git atp-tester &&
cd atp-tester/examples/first-action &&
npm install &&
npm start
```

If Git says `atp-tester` already exists, change that name in both lines, for example to `atp-tester-2`.

This is also the [first action example](https://github.com/agent-trust-protocol/atp-core/tree/main/examples/first-action). Expect six lines that start with `PASS`. The agent gets an identity, one action is allowed, two are stopped, and the signed record is checked, including against an edited copy.

Run `npm start` again. The `did:atp` on the first `PASS` line should be the same as before.

## 2. Make your own agent (about 5 minutes)

```bash
cd ~ &&
npm install -g @atpdeveloper/atp-cli &&
([ -f "${ATP_HOME:-$HOME/.atp}/identity.json" ] || atp identity create --name my-machine) &&
npx --yes create-atp-agent@latest atp-tester-agent --no-dashboard &&
cd atp-tester-agent &&
npm start
```

If it says `atp-tester-agent` already exists, change that name in both lines. If the global install stops with a permission error (`EACCES`), tell us instead of using `sudo`.

Expect these two lines near the end:

```
ATP allow: read README.md
ATP require_approval: rm -rf build (not run: ...)
```

Nothing is deleted. The agent only asks, and prints the answer. If it says `unguarded` instead, your terminal can't find the `atp` command. The first run makes a `~/.atp` folder that holds a signing key and your record. If you already have a key there, it's kept.

## 3. Watch and check the record (about 3 minutes)

```bash
atp watch
```

This prints a local address and opens a page in your browser. If no page opens, open the address yourself. Leave it running and run `npm start` in a second terminal, from the `atp-tester-agent` folder. Each decision should appear on the page with your agent's name and `did:atp`. Press Ctrl+C to stop, then:

```bash
atp audit
atp audit verify
```

`atp audit` lists recent decisions, where `ask` means approval was needed. `atp audit verify` should say `chain intact`. On a machine that's new to ATP it also says `0 unsigned`. If you've used ATP there before, some older records can be unsigned, and that's fine.

## 4. Put one of your own actions behind it (about 5 minutes)

Everything in this step happens in your terminal, the same window where you ran `npm start`. If you picked another folder name in step 2, use it here too.

This command adds one action to `agent.mjs`, the file that lists what the agent asks about, and runs the agent again:

```bash
cd ~/atp-tester-agent &&
perl -i -pe '$_ .= "  { actionType: \x27messaging\x27, name: \x27email a customer\x27 },\n" if /rm -rf build/' agent.mjs &&
npm start
```

Expect one new line:

```
ATP require_approval: email a customer (not run: ...)
```

No email is sent. The agent only asks ATP and prints the answer.

If your prompt changes to something that ends in `>`, the terminal is waiting for the rest of a command. Press Ctrl+C and paste the whole block again.

Now try something your own agent does. Run the command again with your own words in place of `email a customer`, and `filesystem`, `shell`, `network`, `credentials` or `messaging` as the category. Use only letters, numbers and spaces in the command. For anything else, edit the file yourself as shown below. With the default policy, `filesystem` and `network` are allowed, and the other three need approval. Did ATP decide what you would have expected?

Prefer to edit the file yourself? In the terminal, run `open -e agent.mjs` on macOS or `nano agent.mjs` on Linux. In the editor window, not the terminal, add a line like this under the `rm -rf build` line:

```js
  { actionType: 'messaging', name: 'email a customer' },
```

Keep the quotes straight (`'`). Save the file, go back to the terminal and run `npm start`.

## What to send back

- Your operating system, Node.js version, and how many minutes it took.
- The last step that worked, and the exact error if one didn't.
- The first thing that confused you.
- Where you heard about ATP.
- One action in your own work that you'd want checked like this.

Use the [feedback form](https://github.com/agent-trust-protocol/atp-core/issues/new?template=package_feedback.md), which is public, or reply to whoever invited you. Leave out keys, private paths and customer data. We'll ask once more after a week whether you've used it again.

## What it doesn't do yet

- Your own agent is checked only where its code asks. Claude Code and Hermes are checked by hooks their runtime runs.
- The identity is local, so nobody else can look it up yet.
- The signing key sits in your own account. ATP Shield, which moves it to a separate account, is experimental, Linux only and not independently reviewed.
- Windows is untested.
