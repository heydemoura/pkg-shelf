# How long to beat

Every title page (PS4, PS5 and Nintendo Switch) shows how long the game takes to beat, from
[HowLongToBeat](https://howlongtobeat.com): **Main Story**, **Main + Extras**
and **Completionist**, each with the number of players whose times make it up,
in the same dot-matrix digits as the install progress. A link goes to the
game's HowLongToBeat page.

Guests see the times and nothing else: they can't look a title up again, pick
the game or turn the feature off (the server answers 403), and their visits
don't change what is looked up when.

## Looking games up

The server looks up every game on the shelf in the background and keeps the
answers in `hltb.json` in the data folder, so each game is asked about once,
not on every page view. When an admin opens a title that was not looked up
yet, it moves to the front of the line.

- **What is sent:** the game's name (the English one when the package has it),
  nothing else. Only base packages and updates name a game; titles with only
  DLC on the shelf are not looked up.
- **Pace:** one search at a time, 3 seconds apart. When HowLongToBeat answers
  "too many searches", or three searches in a row fail, lookups pause for at
  least 5 minutes, doubling up to 6 hours while it keeps happening.
- **Refreshing:** found games are looked up again after 30 days (their times
  move as players add theirs), games found without times yet after 3 days,
  games not found after 7 days, failed lookups after an hour. Admins can look
  a title up again at any time.
- **Off switch:** Settings, Game lengths. Turned off, nothing is sent and the
  times are hidden; what was looked up is kept for when it is turned back on.

## Matching names

Package names often differ from HowLongToBeat's. Before comparing, names lose
™/®/©, accents, punctuation and case, and roman numerals count as digits
(`Dragon's Dogma 2` is `Dragon's Dogma II`). Then, best first:

1. the same name as the game or one of its aliases (HowLongToBeat lists
   editions as aliases: `Hollow Knight: Voidheart Edition` is `Hollow Knight`);
2. the same name without edition words (`Director's Cut`, `Remastered`,
   `Enhanced Edition`, `- Master Collection Version`, ...);
3. a game whose name starts with the title, before a subtitle
   (`METAL GEAR SOLID V` and `Metal Gear Solid V: The Phantom Pain`);
4. a close name with the same numbers (`Nioh` never matches `Nioh 2`).

DLC, mods and ROM hacks are never picked. When several games are equally
close (remakes share their names with the originals), the one released on the
package's console wins, then the newer one, then the more popular one.

On a real library of 177 titles this matched 175. The other two were a
homebrew app (correctly not found) and an expansion bundle that HowLongToBeat
only lists as DLC.

## Picking the game by hand

When the match is wrong or missing, an admin opens **Not this game?** (or
**Find it**) on the title page, searches HowLongToBeat and picks a game, or
marks the title as not on HowLongToBeat. That choice is kept: later lookups
only refresh the chosen game's times. **Pick automatically** undoes it.

## API

| | |
| --- | --- |
| `GET /api/hltb` | every title on the shelf, and how far the lookups are (guests too) |
| `GET /api/hltb/:titleId` | one title (guests too); for an admin, also looks it up next if it is due and lists other games to pick from |
| `POST /api/hltb/:titleId/refresh` | admin: look it up again now |
| `POST /api/hltb/:titleId/search` | admin: `{ text }`, other games to pick from |
| `PUT /api/hltb/:titleId` | admin: `{ gameId }`, a game from the search, `null` (not on HowLongToBeat) or `"auto"` |

Changes arrive on the event stream as `hltb` events.

HowLongToBeat has no public API. PKG Shelf uses the one its search page uses
(`server/hltb/client.js`): a token from `/api/search/site/init`, then searches
on `/api/search/site`. If HowLongToBeat changes it, lookups fail (and pause)
until PKG Shelf is updated; times already looked up stay.
