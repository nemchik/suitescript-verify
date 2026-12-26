# For agents

Read this before running anything. The rest of the guide is for people and agents alike. These rules and lessons are only for an agent driving the package.

## Rules

- Read the guide installed with the package through `suitescript-verify guide <name>` (`agents`, `setup`, `troubleshooting` and so on; no name prints the README). It prints that version's file, so you need no path into the installed package. When a message names a section, find its heading in that output.
- If you can run the test yourself, do: a **probe** runs in a sandbox through the runner, RESTlet and Suitelet probes alike. Run `suitescript-verify doctor` first, and again after every deploy: its last step asks the deployed runner for its self-check. It only reads, so it is always safe to run.
- Setup is mostly the person's (browser login, role, certificate). Ask the person to run `suitescript-verify setup` in their own terminal: it refuses to run without one, so you never handle a credential or a typed confirmation. When a `doctor` check fails, relay its next step and wait.
- Never add a permission to the runner's role by hand: it holds only what logging in needs, and a probe declares what it needs with `@permission` and runs under an execution role (see [Permissions](probes.md#permissions)). No deploy removes a hand-added one.
- Never run anything in production, never create credentials, and never run a real cleanup yourself. Never run a real deploy yourself either, unless the dry run says a [standing approval](deploy.md#standing-approval) covers it: then run `deploy --approved` once the dry run passes, and tell the person what you deployed.
- Never run `approve`, never write or edit `standing-approval.json`, and never fake a terminal: the approval is the person's to give. When a deploy is refused, relay the reason and wait. `revoke` is always yours to run.
- Never tell the person to remap or reuse a certificate mapping: a machine-to-machine mapping cannot be changed, and a certificate cannot be used again. Any role change needs new key pairs and new mappings (see [Changing a certificate's role](setup.md#changing-a-certificates-role)).
- Send a write to a writing probe, never to a hand-run script (see [Permissions](probes.md#permissions)). Prompt the person to run a snippet by hand (the [methods](verification-method.md#methods)) only when a probe cannot run: setup cannot pass, or the claim needs a person (see [Which method a claim needs](verification-method.md#which-method-a-claim-needs)). Give the exact snippet and say where to run it.
- Before you write a batch of probes, read [Probes](probes.md) and [Troubleshooting](troubleshooting.md): each probe change costs a deploy, and one bad probe can take the whole runner down.

## Lessons for agents

Add a lesson that only an agent needs here, as [Adding a lesson](troubleshooting.md#adding-a-lesson) says.

- **Write probes with your editor or file tools, not a shell heredoc.** Backticks, `${}` and quotes in a probe broke a shell heredoc on Windows.
- **On a NetSuite list of unlabelled checkboxes or options, act on a control by its input name or id.** On pages such as Manage Plug-In Implementations every checkbox can carry the same label (for example "T"), and at 2026.2 a browser tool's find reference for one landed a row off. Read the row's input name or id from the page, act on that, and read the value back.
- **Check for unsaved changes before navigating away from a NetSuite edit page.** At 2026.2 a browser tool's navigate dismissed the "Leave site?" dialog without a word, and the changes on the page were lost. Save or cancel first, or read the page for unsaved edits before you navigate.
- **An agent's tool can refuse the deploy command.** An auto-mode classifier blocked a deploy dry run chained in one shell line with other commands. Run the dry run alone and say so if it is still refused; the real deploy is the person's anyway, unless a [standing approval](deploy.md#standing-approval) covers it.
