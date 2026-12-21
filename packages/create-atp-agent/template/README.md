# Agent Trust Protocol starter

Run `npm start` after installing dependencies (Node.js 20 or newer).

On the first run the agent creates its did:atp identity and saves it in `.atp/identity.json`; every later run loads the same one. The file holds the agent's secret keys: it is owner-only and listed in `.gitignore`. Back it up privately. The identifier (`did:atp:localhost:...`) is local and not publicly resolvable until you publish a DID document.

Before each action the agent asks ATP with `atp guard hook agent` (see `guard.mjs`) and acts only on `allow`. Install the ATP CLI to answer it:

```bash
npm install -g @atpdeveloper/atp-cli   # 0.5.0 or newer
npm start
atp watch                              # see each decision with this agent's did:atp
```

Your ATP policy (`~/.atp/settings.json`, `safe-default` by default) decides, or ATP Shield where it is installed. Without the CLI the agent prints `unguarded` and runs nothing. The example executes no tools; put your own tool calls behind `askAtp`.

The same identity works with the CLI directly: `ATP_HOME=.atp atp identity show`.

The optional `.atp.json` file is configuration metadata from the local wizard; the starter does not load or enforce its profile and capabilities.
