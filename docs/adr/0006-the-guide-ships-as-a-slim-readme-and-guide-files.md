# The guide ships as a slim README and guide files

The guide that ships with each version is a short README plus topic files in a `guide/` folder, and the rules for agents live in `guide/agents.md`, not in the README. The README held everything until it passed 700 lines, past the point where people or agents could find a section or a reviewer could keep it consistent. So it now holds only the pitch, install, a basic quick start, a one-line pointer telling agents to read `guide/agents.md` first, and an index of the guide files. Each file, the README included, has a line cap that a test enforces. Everything a downstream project needs still ships, and a downstream project still reads the installed copy.

## Considered options

- Shipping the repository's `docs/` folder: rejected, it holds ADRs and agent notes that must not ship, and renaming it would move every path the repository's agents and tools use.
- Keeping "For agents" in the README, because it's the first thing an agent reads: rejected, the README is for people installing the package. A bold pointer right after the pitch gets an agent to the rules in one hop, and a file of their own leaves room for the lessons that only agents need.
- Keeping Settings in the README as a lookup table: rejected, it goes in `guide/setup.md` with the steps that write those keys, so the README stays install and usage only.
- Links pinned to the version's tag, so that npmjs.com does not send readers to `main`: rejected, it needs a build step for a page few readers use. The README says the installed copy is the authority.

## Consequences

Moving sections changes their anchors. Links into the README from outside the package, such as the plugin repository's, break at the release that splits it, and that release lists every moved anchor for those consumers. The CLI's messages name a guide file and section, not "the README", and a test checks that every link between shipped files resolves.
