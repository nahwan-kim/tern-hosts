# 모든 호스트 (tern-hosts)

Every Tern host's panes in one Tern pane. Tern's phone apps show one host's sessions at a time
([stencil-hq/tern-sdk#278](https://github.com/stencil-hq/tern-sdk/issues/278)); run this in a pane on the
host the phone connects to, and the other hosts' agents show up beside its own.

It draws native UI through the [Tern Surface Protocol](https://docs.stencil.so/tern/protocol/index.html), so
it looks the same on the desktop and on a phone, and reads the hosts with Tern's own CLI: `tern inspect` and
`tern ls` locally, the same commands over ssh for the others.

## What it does

- Lists every pane in every Tern window on every host: its title, where it lives (`host · session`), folder,
  and its state. Agents read `답변 필요` (an `ask` waiting), `실패`, `중단됨`, `작업 중`, `완료` or `대기`;
  other panes are `셸`. Panes that need you come first, then agents, then shells; rows keep their place
  while activity changes.
- Tabs filter by host.
- A pane's page shows its latest screen (`tern capture --surfaces`, agent chats as Markdown) and refreshes it
  every 2 seconds.
- The composer at the bottom names the pane it writes to and sends what you type there as a paste plus
  Enter (`tern send`), by Enter or its `보내기` button, so you can answer an agent on another host. Esc,
  Enter, ↑ and ↓ buttons press those keys in the pane.
- `화면에 열기` switches your view to the pane, for panes in the same Tern window as the dashboard.

Every client draws the same view, and the surface's stylesheet picks the layout by that client's window
width (`@media (max-width: 720px)`), so the desktop and the phone can watch the same dashboard at once. A wide
window shows the table beside the selected pane. A phone shows a list grouped by state with large rows, and
a tap opens the pane's page; the large `목록으로` button at the bottom goes back. A pane narrower than 110
columns shows the phone layout to everyone.

## Run

```sh
bun install
bin/tern-hosts --self lab 9ooniq-master=master
```

`--self LABEL` names this machine; every other argument is a peer, `SSH-ALIAS[=LABEL]`. Peers need key-based
ssh (it runs with `BatchMode=yes`) and `tern` in `~/.local/bin`. One ssh connection per peer is kept open
with `ControlMaster` for the refreshes.

Our hosts each have a `~/.local/bin/tern-hosts` wrapper with their peers filled in, so on the phone: open a
tab on lab and type `tern-hosts`.

Keys on a keyboard: ↑/↓ or j/k move, Tab switches hosts, Enter or i starts writing, Esc goes back,
r refreshes, q or Ctrl+C quits.

## Limits

- Agent state comes from the end of each agent's omp session file (the last 32 KB, read only when the
  file grew). A message longer than that, or a session file the host can't read, leaves the state at `대기`.
- A pane on another host cannot be opened in place: the phone app still has to switch hosts for that. The
  dashboard lets you read and answer it without switching.

## Develop

```sh
bun test
bun run typecheck
```
