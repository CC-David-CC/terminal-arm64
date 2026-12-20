# Terminal (ARM64) and browser QCodex 0.179

**20 December 2026** · [Terminal source 93a25191](https://github.com/CC-David-CC/terminal-arm64/tree/93a251910dcba38985323d93699e2f4c29c54407) · [WebOS launcher checks](https://github.com/CC-David-CC/desktop/blob/8de3a881728b2470f38803798b0c800f23a34d0e/tests/qcodex-launcher.test.mjs)

## Choose a shell

| Under Apps → Programming | What opens | First check |
| --- | --- | --- |
| **Terminal (ARM64)** | A one-CPU Alpine Linux guest with an interactive `/bin/sh` shell. Guest and signed-in sessions can use it. | Wait for **Shell ready**. Type `pwd`, then `ls` to see your Files in `/workspace`. |
| **qcodex** | A separate signed-in guest with Bash, Python and the native 0.179.0 CLI. | Choose **Open terminal**. Use Bash while the rest loads. When ready, run `qcodex` and check `/model` before sending a request. |

Try saving a new note from Terminal (ARM64). Choose an unused name, run `nano trial-note.txt`, type a short line, then press **Ctrl+O**, **Enter**, **Ctrl+X**. In **System Tools → Files**, open the note. Reopen the terminal and check `cat trial-note.txt`. In a guest session, download or transfer your files before leaving the tab. Signed-in changes under `/workspace` affect your account. Closing the window stops its VM and discards temporary files outside the mount.

## App controls and packaging

[Terminal controls](../program.mjs) for a permitted chat window include `terminal-send` and `terminal-read`. A send confirms input delivery. Read the screen to check the result. **Stop** blocks new chat actions. Running processes can continue. These controls are separate from the browser QCodex MCP catalog. There is no Terminal provider among the 28 app functions offered by signed viewer `e0108600` or the 274 in review.

[Terminal](../index.mjs) and [browser QCodex](https://github.com/CC-David-CC/webos-qcodex/blob/de18716d6ec49d66dcc00c91184d7ac40e89d58c1914970efd3f06015f979597/index.mjs) share rendering, Files support and the pinned Unkernel runtime. The [Terminal lock](../runtime-lock.json) selects the 9,744,384-byte base image `d2aa4471`. The [QCodex guest recipe](https://github.com/CC-David-CC/webos-qcodex/blob/de18716d6ec49d66dcc00c91184d7ac40e89d58c1914970efd3f06015f979597/guest/GUEST.md) extends that base to a separate 383,651,840-byte image `bf9bcefb` with its own history mount and signed model bridge.

Use [prepare-runtime.mjs](../prepare-runtime.mjs) with Node 24 and the [build prerequisites](../README.md). The [WebOS builder](https://github.com/CC-David-CC/WebOS/blob/12f69a08059add02c2d55c896c86af15d8858b2f/scripts/build_viewer.mjs) uses `--terminal account-home` with `--terminal-arm64-inputs` for this launcher and `--qcodex-inputs` for the assistant. Each can be packaged independently.

## Test coverage

The 13 December development desktop checks ran Terminal as a guest and with isolated account storage. Intel UHD 620 passed at 390 and 1366 CSS pixels. SwiftShader passed at 390, 820 and 1366. The checks included input cancellation, Files download and reading the saved note from another shell. See the [workspace tests](../tests/workspace.test.mjs) and [browser regression](../tests/browser-regression.mjs).

The 20 December signed Intel and software startup checks on `e0108600` exercised the separate **qcodex** launcher. Repeat cold and warm starts for **Terminal (ARM64)** itself on the assembled viewer. Touch emulation leaves physical phone keyboards, system clipboard permissions and real ARM hardware unverified.
