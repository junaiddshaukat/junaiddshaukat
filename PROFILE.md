# Updating the profile

Edit `profile.config.json` and rebuild with Node 22. The generator writes `README.md` and both sizes of each panel under `profile/generated/`.

```sh
# Refresh the data from GitHub and npm
GITHUB_TOKEN=$(gh auth token) node scripts/build-profile.mjs

# Preview with the last successful data, without making network requests
node scripts/build-profile.mjs --offline
```

## What to edit

- `profile` controls the signature, intro and stats. Use `\n` for a line break in the intro. The generator fills in `{merged}`, `{repoCount}`, `{npmTotal}` and per-package values such as `{npm:@isdisposable/js}`.
- `openSource.highlights` appears above the fold. Each entry has a name, a logo from `profile/assets/logos/` and a short Markdown note. Use `label` and `url` to link to a program or release team. Omit `repos` for a role that is independent of PRs.
- `openSource.projects` populates the expandable list. Group related repositories in a single `repos` array. Use each repository once across both lists. A newly discovered repository appears automatically until you give it a description.
- `featured` lists source repositories in reading order. The generator lays them out two per row. Use `name`, `url`, `icon` and a `line` that fits on one desktop line or two mobile lines. Add `compact` or `compactLine` for a shorter title or description on phones. Desktop cards show `meta` beside the title. Set `repo` to `owner/name` to use `{forks}` in either layout.
- `explore` lists Markdown links to runnable examples and demos under the cards.
- `community.ambassadors` and `community.events` supply the compact logo links. Each entry uses a unique logo filename in `profile/assets/logos/`, a destination URL and a name for the tooltip and screen readers.
- `links` controls the footer.

## How it works

The GitHub search counts public merged pull requests authored by the profile owner in repositories outside their account. Each count links to its search. The daily workflow reruns the generator on a schedule and after changes to the inputs. Failed lookups and incomplete PR searches fall back to the last good data in `profile/cache.json`.

Each star represents one of those merged pull requests. The generator uses a fixed seed so a new merge adds a star without moving the others.

The pixel landscape and cards are drawn by `scripts/build-profile.mjs` with no external dependencies. GitHub serves them as images, so the artwork embeds its fonts. Geist Mono, Instrument Sans and Gochi Hand are licensed under the SIL Open Font License. See `fonts/OFL-*.txt`.
