SunMoonAI Windows agent — 0.3.0 candidate

Official Node 24.19.0 + Codex 0.170.0 + JavaScript. No separately installed
Node, npm, pnpm, Python or custom compiled executable is needed.
Licenses are included. Windows 10/11 x64, current user's interactive session.

Obtain the directory and manifest SHA256 through the owner-approved channel.
An unsigned manifest checks integrity, not publisher identity. Do not disable
application control or bypass PowerShell execution policy if blocked.

From the delivery directory, PowerShell:
  .\install.cmd --manifest-sha256 <delivery SHA256>
  .\install.cmd --manifest-sha256 <delivery SHA256> --apply
First command previews; second installs into
%LOCALAPPDATA%\Programs\sunmoon-link. Existing targets are never overwritten.
Installation does not start, enable autostart, change PATH or elevate.

Use sunmoon-link.cmd in the INSTALLED directory:
  menu                     Fresh machine: open the local browser connection page.
                           Enter the displayed code yourself at the website and
                           approve. Pairing saves configuration, enables logon
                           startup and starts the background agent by default.
                           Existing connection: start the agent and open tray.
  pair --page              Reconnect through the same browser page. Replaces
                           the account's previous agent token after approval.
  init ... --token-prompt   Advanced diagnostic entry; hidden local input only.
  start --background       One background agent; local approvals use a GUI.
  tray                     Status, start/stop, roots and permissions settings.
  tray stop                Close tray only; background stays running.
  status                   Running state, connectivity and refusal reason.
  stop                     Gracefully stop this agent and its executor tree.
  autostart enable          Current-user logon task, Limited privileges.
  autostart disable         Remove this configuration's matching task.
  autostart status          Inspect task without changes.
  sandbox-setup --elevated  Optional UAC after init, while stopped. Same user only.
                           Skip it to use the unelevated sandbox.
  mcp import               Foreground confirmation; no credentials imported.
                           HTTP runs locally and requires network ceiling on.

In tray settings, check each directory to grant access. Adding a directory only
remembers a candidate; unchecked directories grant no access. You can uncheck
all directories. Save, then stop/start to apply. Double-click the tray icon for
online/offline state and the latest connection reason. If the browser cannot
open, this status window shows the local page address and connection code.
Use tray settings to grant directories after connecting; none are granted by
the pairing page.

Local approval requires the displayed
fresh code and Allow button. Close, timeout or disconnect refuses. It cannot
remove sandboxing or add roots; a durable server audit receipt is also required.

Uninstall from the EXTERNAL delivery directory (keep it until uninstall):
  .\uninstall.cmd --manifest-sha256 <delivery SHA256>
  .\uninstall.cmd --manifest-sha256 <delivery SHA256> --apply
Removes matching task, closes tray, stops agent, removes verified program files.
Configuration/token and logs remain by default. Add --remove-config explicitly
only to delete the dedicated DEFAULT %USERPROFILE%\.sunmoon-link and the five
owned rotating logs. Custom SUNMOON_AGENT_HOME deletion is refused. Unknown or
modified installed files stop removal. For a different installed version add
--installed-manifest-sha256 with that version's trusted delivery checksum.
Manual upgrade: uninstall preserving config, install the verified new package,
start and re-enable autostart if desired. Automatic update is out of scope.
Your separate %USERPROFILE%\.codex is untouched.

Candidate for owner/Fable review. Clean Windows 10/11, actual reboot, optional
UAC setup and live GUI approval are separate acceptance items. Local tests alone
do not mean full production acceptance.

Renamed in 0.5.0: before 0.5.0 the agent was called sunmoon-agent. The web install
script first removes an existing %LOCALAPPDATA%\Programs\sunmoon-agent with
`uninstall.mjs --legacy` (verified against that installation's own manifest; its
login task SunMoonAgent-* is disabled and its processes stopped). The old config
%USERPROFILE%\.sunmoon-agent and old logs are kept. 0.5.0 uses .sunmoon-link and
must be connected again.
