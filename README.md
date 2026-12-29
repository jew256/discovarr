# Discover

A page for finding movies and shows, rating them, and requesting them through your existing Seerr. It runs next to Seerr on the same machine and has no dependencies beyond Node.

## Install with Docker

1. Copy this folder to the machine that runs Seerr.
2. In the folder, copy `.env.example` to `.env`. Fill in `SEERR_API_KEY` (Seerr: Settings, General) and choose an `APP_PASSWORD`.
3. Run `docker compose up -d --build`.
4. Open `http://<that machine>:5056` and sign in.

Without Docker, use Node 20.6 or newer. In `.env`, change `host.docker.internal` to `localhost`, then run `node --env-file=.env server.js`.

Keep the page on your home network or behind a VPN. It uses plain HTTP, and it can request and delete media.

## Install on Unraid, with updates from GitHub

1. Put this folder in a GitHub repository. In `unraid/discover.xml`, replace every `OWNER/REPO` (and the one `REPO` at the end of the Registry line) with yours, in lower case on the Repository line.
2. On GitHub, publish a release, for example `v1.0.0`. The "Release image" action tests the app and builds the image. Only a published release does this; a plain commit doesn't.
3. The first time, open the new package on GitHub and set its visibility to Public, so Unraid can download it without a login.
4. Copy `unraid/discover.xml` to `/boot/config/plugins/dockerMan/templates-user/my-discover.xml` on the Unraid device. Then choose it under Docker, Add Container, Template, and fill in the Seerr API key and a password.

For a new version, publish another release. "Check for Updates" on Unraid's Docker tab then offers it, and nothing changes until you apply it. Your data stays in `/mnt/user/appdata/discover`.

## What to check first

Open Settings on the page. The "New seasons" part says whether Sonarr can be reached and whether it has a quality profile that only accepts 1080p or better. If Sonarr can't be reached, set `SONARR_URL` in `.env` and run `docker compose up -d` again. On Unraid, edit the container instead.

## Auto-delete

- It is off until you turn it on in Settings. Turning it on lists what is past the limit first.
- After you turn it on or change a limit, nothing goes before the notice period (7 days) is over. At most 10 titles go per day. You can change both.
- "Never delete" on the Library page keeps a title. A title can also have its own limit there. Liked titles are kept unless you change that.
- Deleting goes through Seerr, which removes the title and its files from Radarr or Sonarr. A show goes as a whole, not by season or episode. A new season restarts the show's clock.
- Titles that Radarr or Sonarr don't manage are never deleted.
- If a deleted title is on your Plex Watchlist and Seerr requests your watchlist automatically, Seerr will download it again. Take it off the watchlist.

## New seasons

- It is on from the start. It looks every six hours for seasons that have premiered. Seasons that were already out when it first saw a show are not fetched.
- It follows shows in your library, and shows you watched before. With `PLEX_URL` and `PLEX_TOKEN` set, "watched" means at least three episodes in the server owner's Plex history. Without them, it means shows that used to be in your library.
- Turn a show off with "Get new seasons" on the Library page or in its details. This also sets "Monitor New Seasons" to "None" for that show in Sonarr.
- Sonarr picks the release, so the quality rule is a Sonarr quality profile. If a show uses a profile that allows less than 1080p, it is moved to one that doesn't when a new season arrives. Sonarr may then also upgrade older episodes of that show that it still monitors.
- Shows set to add new seasons in Sonarr itself skip this check. Settings tells you how many there are.

## Download progress

Progress comes from the Radarr and Sonarr queues, which already follow your download client, such as qBittorrent, so there is nothing extra to set up. It updates every five seconds while something is downloading, and shows on posters, in a title's details, and on the Requests and Library pages. A torrent that you add to qBittorrent yourself, outside Radarr and Sonarr, doesn't show.

If the Requests page says it can't use Radarr or Sonarr, set `RADARR_URL` or `SONARR_URL`. Until then it falls back to Seerr's own copy, which is up to a minute old.

## Where the top 10 rows come from

- Netflix: its own weekly chart, for any country it publishes.
- Hulu, Disney+, Prime Video, HBO Max, Apple TV+, Paramount+, Peacock: US charts from FlixPatrol, through public lists that one MDBList user (`diimaan`) maintains. If a list goes away, the row shows that service's popular titles and says so.

## Your data

Ratings, keep marks and settings are in the `discover-data` volume, in `state.json`. API keys stay on the server and are never sent to the browser.

Tests: `npm test`.
