# Discover

A page for finding movies and shows, reviewing and ranking them, and downloading them through your existing Seerr. People sign in with their Jellyfin account. It runs next to Seerr on the same machine and has no dependencies beyond Node.

## Install with Docker

1. Copy this folder to the machine that runs Seerr.
2. In the folder, copy `.env.example` to `.env`. Fill in `SEERR_API_KEY` (Seerr: Settings, General) and check that the Seerr and Jellyfin addresses are right.
3. Run `docker compose up -d --build`.
4. Open `http://<that machine>:5056` and sign in with your Jellyfin account.

Without Docker, use Node 20.6 or newer. In `.env`, change `host.docker.internal` to `localhost`, then run `node --env-file=.env server.js`.

Keep the page on your home network or behind a VPN. It uses plain HTTP, so Jellyfin passwords typed here are not encrypted on the way, and it can delete media.

## Install on Unraid, with updates from GitHub

1. On GitHub, publish a release, for example `v1.0.0`. The "Release image" action tests the app and builds the image. Only a published release does this; a plain commit doesn't.
2. After the first build, open the `discovarr` package on GitHub and make sure its visibility is Public, so Unraid can download it without a login.
3. In the Unraid terminal, run:

   ```
   wget -O /boot/config/plugins/dockerMan/templates-user/my-discovarr.xml https://raw.githubusercontent.com/jew256/discovarr/master/unraid/discover.xml
   ```

4. Under Docker, Add Container, pick `discovarr` in the Template list. Fill in the Seerr API key and check the addresses, then Apply.

For a new version, publish another release. "Check for Updates" on Unraid's Docker tab then offers it, and nothing changes until you apply it. Your data stays in `/mnt/user/appdata/discovarr`.

## What to check first

Open Settings on the page. The "New seasons" part says whether Sonarr can be reached and whether it has a quality profile that only accepts 1080p or better. If Sonarr can't be reached, set `SONARR_URL` in `.env` and run `docker compose up -d` again. On Unraid, edit the container instead.

## Accounts

- Each Jellyfin account has its own ratings, reviews, ranking, suggestions and list. The heart on a poster adds a title to "My list". Suggestions come from titles rated 4 stars or more, and the higher someone ranked a title, the more it counts. What they watched in Jellyfin helps while they have few ratings.
- Jellyfin admins can change settings, auto-delete, "Change expiry", "Delete" and "Get new seasons", because these affect everyone. Others can't.
- Downloads are made as the matching Seerr user, so Seerr's approvals and limits apply. Jellyfin users who aren't in Seerr can't download until an admin imports them there or sets `SEERR_USER_ID`.
- Passwords go to Jellyfin and are not stored. The sign-in token is kept in `state.json`, and signing out ends it on every device.

## Reviews and ranking

- A rating is 0 to 5 stars in steps of a half, with an optional text. Titles you give 0 to 2 stars stop showing up in Discover, except in the top 10 rows and in search.
- "Start ranking" on the Reviews page asks which of two titles you liked more until every reviewed title has its own place. There are no ties. You can stop halfway and go on later.
- Under Settings, anyone can link their public Letterboxd profile. New reviews and ratings come in every hour, with half stars. The feed only holds a person's latest entries, and entries without stars are skipped. Reviews written or changed here are never overwritten, and nothing is sent to Letterboxd.
- Ranking ignores your stars, so a 3-star title can end up above a 4-star one.

## Auto-delete

- It is off until you turn it on in Settings. Turning it on lists what is past the limit first.
- After you turn it on or change a limit, nothing goes before the notice period (7 days) is over. At most 10 titles go per day. You can change both.
- "Change expiry" on the Library page or in a title's details gives a title its own limit, or keeps it with "Never delete". Titles that anyone gave 4 or 5 stars are kept unless you change that.
- Deleting goes through Seerr, which removes the title and its files from Radarr or Sonarr. A show goes as a whole, not by season or episode. A new season restarts the show's clock.
- Auto-delete skips titles that Seerr hasn't linked to Radarr or Sonarr.
- "Delete" on the Library page or in a title's details removes it from disk right away, after a confirmation. For titles that Seerr hasn't linked, it looks in Radarr or Sonarr itself, and then in Jellyfin. Deleting through Jellyfin only works if Jellyfin lets your account delete media.
- If Seerr downloads titles from a watchlist automatically, take a deleted title off that watchlist, or Seerr will download it again.

## New seasons

- It is on from the start. It looks every six hours for seasons that have premiered. Seasons that were already out when it first saw a show are not fetched.
- It follows shows in your library, and shows that were watched before but are gone now. "Watched" means that someone who signed in here played at least three episodes in Jellyfin, or that the show used to be in the library. A show that people only gave 0 to 2 stars is skipped.
- Turn a show off with "Get new seasons" on the Library page or in its details. This also sets "Monitor New Seasons" to "None" for that show in Sonarr.
- Sonarr picks the release, so the quality rule is a Sonarr quality profile. If a show uses a profile that allows less than 1080p, it is moved to one that doesn't when a new season arrives. Sonarr may then also upgrade older episodes of that show that it still monitors.
- Shows set to add new seasons in Sonarr itself skip this check. Settings tells you how many there are.

## Download progress

Progress comes from the Radarr and Sonarr queues, which already follow your download client, such as qBittorrent, so there is nothing extra to set up. It updates every five seconds while something is downloading, and shows on posters, in a title's details, and on the Downloads and Library pages. A torrent that you add to qBittorrent yourself, outside Radarr and Sonarr, doesn't show.

If the Downloads page says it can't use Radarr or Sonarr, set `RADARR_URL` or `SONARR_URL`. Until then it falls back to Seerr's own copy, which is up to a minute old.

## Where the top 10 rows come from

- Netflix: its own weekly chart, for any country it publishes.
- Hulu, Disney+, Prime Video, HBO Max, Apple TV+, Paramount+, Peacock: US charts from FlixPatrol, through public lists that one MDBList user (`diimaan`) maintains. If a list goes away, the row shows that service's popular titles, and its heading says "Popular" instead of "Top 10".

## Your data

Reviews, rankings, keep marks and settings are in the `discover-data` volume, in `state.json`. API keys stay on the server and are never sent to the browser.

Tests: `npm test`.
