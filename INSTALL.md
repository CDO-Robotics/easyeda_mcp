# Installing the EasyEDA Pro MCP (CDO Robotics build)

This lets Claude Desktop read and edit your open EasyEDA Pro schematic and PCB. It is the CDO Robotics build of VLab Software's open-source [easyeda_mcp](https://github.com/VLab-Software/easyeda_mcp) (MIT).

You need two files from the same release:

| File | Goes into |
| --- | --- |
| `easyeda-pro-mcp-cdo_v1.4.1-cdo.1.mcpb` | Claude Desktop |
| `easyeda-mcp-bridge_v0.5.3.eext` | EasyEDA Pro |

You do not need Node.js, git or a terminal. Claude Desktop runs the server with its own built-in runtime.

## Before you start

- Install Claude Desktop (Windows or macOS) and sign in.
- Install EasyEDA Pro 2.3.0 or later (the desktop app or the browser editor).
- If you already installed VLab's official "EasyEDA Pro MCP" bundle, remove it first: Claude Desktop → Settings → Extensions. Both use local port 8765, so only one can work at a time.

## 1. Install the server in Claude Desktop

1. Double-click `easyeda-pro-mcp-cdo_v1.4.1-cdo.1.mcpb`.
   - If double-clicking does nothing, open Claude Desktop → **Settings → Extensions → Advanced settings → Install Extension…** and select the file. You can also drag the file onto the Extensions page.
2. Claude Desktop shows **EasyEDA Pro MCP (CDO Robotics build)**. Click **Install** and make sure it is switched on.
3. Quit Claude Desktop completely (on Windows, right-click the tray icon → Quit) and open it again.

## 2. Install the bridge in EasyEDA Pro

1. In EasyEDA Pro, open **Extensions → Extensions Manager**.
2. Click **Import** and select `easyeda-mcp-bridge_v0.5.3.eext`.
3. Find **EasyEDA MCP Bridge** in the list and turn on **Allow interactive with external**. Without this setting, EasyEDA blocks the connection to Claude.
4. Open a project, then a schematic or PCB document.
5. In the top toolbar, click **MCP Bridge → Connect**.

If you replace an older version of the bridge, import the new `.eext`, check that **Allow interactive with external** is still on, and restart EasyEDA Pro.

## 3. Check that it works

In a new Claude Desktop chat, ask:

> Run easyeda_doctor and tell me whether the EasyEDA bridge is connected.

You should see `connected: true`, server version `1.4.1-cdo.1` and extension version `0.5.3`. Then try:

> What components are on the open schematic?

Claude asks you to confirm every change before it edits your design.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Claude has no EasyEDA tools | Check that the extension is on in Settings → Extensions, then fully quit and reopen Claude Desktop. |
| `connected: false` | In EasyEDA, click **MCP Bridge → Reconnect**. Check that **Allow interactive with external** is on, and that a schematic or PCB document is open. |
| "Port 8765 in use" or "Connection closed" | Another program is using the bridge port, usually a second copy of this server (VLab's official bundle, or Claude Code configured with a different build). Remove or stop the other one, then restart Claude Desktop. |
| `compatibility: false` | The `.mcpb` and `.eext` come from different releases. Install both files from the same release. |
| EasyEDA menu shows no **MCP Bridge** | Restart EasyEDA Pro after importing the `.eext`. |

## Using it from Claude Code as well (optional)

Claude Code needs Node.js 20 or later. The `.mcpb` file is a zip archive. Copy it, rename the copy to `.zip`, and extract it to a permanent folder, for example `C:\Tools\easyeda-pro-mcp-cdo`. Then run:

```bash
claude mcp add easyeda-pro --scope user -- node "C:/Tools/easyeda-pro-mcp-cdo/server/index.cjs"
```

Only one copy of the server can hold the bridge port. A second copy relays its calls through the first, so Claude Desktop and Claude Code can run at the same time.

## Uninstalling

- Claude Desktop: Settings → Extensions → EasyEDA Pro MCP (CDO Robotics build) → Uninstall.
- EasyEDA Pro: Extensions → Extensions Manager → EasyEDA MCP Bridge → Uninstall.
