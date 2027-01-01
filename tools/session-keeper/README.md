# Session keeper

Brings one named Claude Code session back when it is gone. **Not installed anywhere.** Installing it on a PC needs Matt's yes for the exact commit.

One run is one check: `node keeper.js <config.json>`, started every 10 to 15 minutes by a scheduler that never runs two at once.

| Seen | Done |
|---|---|
| Session is running | Nothing |
| Gone at one check | Written down |
| Gone at two checks in a row, at least 5 minutes apart | One command: `claude --bg --resume <id> "<prompt>"` |
| List can't be read, or looks different than expected | Nothing |
| State file damaged, or can't be saved | Nothing; it stops with an error |
| Already tried within the hour, or 4 times in 24 hours | Nothing |
| Resumed, but the session is not in the list, or a new one is | It writes the file `PAUSE` and says `look` at every check until a person deletes it |
| The resume command failed and started nothing | Reported; tried again after an hour |

It never stops a process, changes a permission or passes an option.

```json
{
  "sessionId": "the full session id",
  "claude": "C:/Users/<name>/.local/bin/claude.exe",
  "cwd": "a trusted project folder",
  "dir": "an existing folder for state.json, keeper.log and PAUSE",
  "prompt": "Read the handoff file <path> and carry on."
}
```

- **Turn it off:** create a file `PAUSE` in `dir`. Do this before you close the chat on purpose.
- **After a handover to a new chat:** change `sessionId`, or the old chat comes back.
- **Result:** the last line of `keeper.log`. Exit code 1 means someone should look.
