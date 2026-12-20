# Terminal (ARM64)

[Terminal (ARM64) and browser QCodex 0.179](docs/browser-qcodex-179.md) explains the two launchers, guest disks and Files access.

## Use the open terminal from chat

Open a saved private WebOS chat without attachments. In **Sources and tools**, choose **Tools** and enable **Ask to use apps**. Open Terminal (ARM64), wait for an empty prompt and choose **Allow terminal control** for that window. In Open WebUI, try “In the ARM64 terminal, run a command to show the current date and read the output.” AI Chat takes one action at a time. Ask it to “Read the terminal screen” separately.

Input uses the open browser guest and appends Enter. A send receipt confirms delivery. Read the screen to check the result. Text input supports up to 8,000 characters per action and reads return up to 6,000 characters from the current viewport. The user can scroll to a different section or type to take over.

This guest can change or delete account files under `/workspace`. Avoid private data in the shared terminal. **Stop** prevents new chat actions. It cannot reverse a command or stop an already running process. [See the guide and examples](https://github.com/CC-David-CC/open-webui/blob/webos/craft-live/webos/USING-OPENVIKING.md#try-the-terminal).

## Open the terminal yourself

Open **Apps → Programming → Terminal (ARM64)** in WebOS. The window uses the
shared Terminal controls and runs a one-CPU Alpine Linux guest with Unkernel.
Its shell starts in `/workspace`. The x86 Terminal exposes the same workspace
at `/workspace` and `/home/guest`.

Use `nano filename` to edit, **Ctrl+O**, **Enter** to save, and **Ctrl+X** to exit.
Open the file in **System Tools → Files** from the same session. Guest files
live in this tab until sign-in or registration transfers them to the account.
Sign-in pauses the writers and uses version checks during transfer. An account
file with different contents needs a separate name. Account Files persist
across logins. Changes to the Linux root and `/tmp` live in the running VM.
Closing the ARM64 window stops that VM.

## Use the ARM64 shell

Wait for **Shell ready** before typing or pasting. A stopped shell
disables input. Close the window and reopen **Terminal (ARM64)** to start
a fresh session. Closing during startup also releases the kernel.

You can type, paste, or press **Ctrl+C** while output is still arriving.
The Linux program controls echo, so hidden input stays hidden. The terminal
queues output in order and pauses the stream only when the renderer falls
behind. Terminal (ARM64) and qcodex use the same output and Files code.

Each new directory listing reads Files again. Linux can reuse up to two
metadata checks per child for one second. If a large listing takes longer,
the next lookup refreshes the remaining names together. When entering a
folder, Linux can reuse its type for two immediate checks within 100 ms.
A timer can refresh the desktop without interrupting the walk. Opening,
saving, renaming and deleting still use fresh Files operations. WebOS Files
excludes hidden names such as `.git` in `/workspace`. Linux can check for
those names locally. The rest of the guest filesystem keeps its own rules.

For a first check, type `echo $((11*13))` and press Enter.
Run `cd /workspace`, then `(set -C; echo hello > demo.txt)` to avoid replacing an existing file.
Open **Files** and check the note. Reopen the app and run
`cat /workspace/demo.txt`. Download guest files before ending the session.

## Browser checks on December 13, 2026

Chromium 141 on Linux ran the WebOS development desktop with the pinned
guest images. Each profile ran once as a guest and once with an isolated
ordinary account. Times measure opening the app to the first command result.

| Browser graphics | Viewport widths | First result | Outcome |
| --- | --- | --- | --- |
| Intel UHD 620 | 390 and 1366 px | 1.9 to 2.1 s | Passed |
| SwiftShader software | 390, 820 and 1366 px | 3.1 to 4.1 s | Passed |

Both modes supported this workflow. The check used an emulated phone and
tablet layout, verified the active adapter, canceled input, downloaded a
unique note through Files, checked every byte and read it in a new shell.
The signed-in Files command `inspect-folder` found that same note using a
filename query. Guests had no such command. Terminal (ARM64) exposes no
delegated shell command. The tests used the visible controls.

The clipboard check used a private simulation for success and denial.
OS clipboard permissions remain unverified.

This checks the ARM64 guest in an x86 browser. Physical ARM devices and
native phone keyboard behavior remain unverified.

## Prepare the runtime

From this component, run `node prepare-runtime.mjs NEW_OUTPUT_DIRECTORY`
using Node 24, curl, tar and mkfs.erofs 1.9.1. Set
`WEBOS_ARM64_MKFS` to the absolute binary path if needed. The build bootstraps
from the signed Alpine packages and SHA-256 values in
[runtime-lock.json](runtime-lock.json). The package keys are the keys from
the pinned Alpine disk. The generated EROFS disk includes GNU nano and
ncurses and has a read-write overlay in the running guest.

The JavaScript SDK and Linux Wasm follow the exact upstream Unkernel release
in the lock. The recipe uses the Alpine ARM64 image for that release. Upstream
provides the SDK and Linux source under the licenses packaged with the runtime.
The nano and ncurses build sources are in the Alpine aports `3.24-stable`
branch under `main/nano` and `main/ncurses`.
[Unkernel release](https://github.com/pithings/unkernel/releases/tag/v0.3.0-261130-3ef745b)
[Alpine aports](https://gitlab.alpinelinux.org/alpine/aports/-/tree/3.24-stable/main)

## Regression checks

Run from the WebOS parent with its locked JavaScript dependencies installed.

```sh
node --test apps/terminal-arm64/tests/workspace.test.mjs
node apps/terminal-arm64/tests/browser-regression.mjs http://127.0.0.1:17689 /path/to/evidence
node apps/terminal-arm64/tests/benchmark.mjs http://127.0.0.1:17689 /path/to/benchmarks.json
```

The browser test needs an isolated WebOS development server with account Files
and both guests enabled. It creates disposable accounts. `CHROMIUM` can select
the Chromium executable. Deploying on a real site uses the release process from
the WebOS parent.
