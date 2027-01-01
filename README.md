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

Open Settings on the page. The "New episodes" part says whether Sonarr can be reached and whether it has a quality profile that only accepts 1080p or better. If Sonarr can't be reached, set `SONARR_URL` in `.env` and run `docker compose up -d` again. On Unraid, edit the container instead.

## Accounts

- Each Jellyfin account has its own ratings, reviews, ranking, suggestions and list. The heart on a poster adds a title to "My list". Suggestions come from titles rated 4 stars or more, and the higher someone ranked a title, the more it counts. What they watched in Jellyfin helps while they have few ratings.
- Jellyfin admins can change settings, auto-delete, "Change expiry", "Delete" and "Get new episodes", because these affect everyone. Others can't.
- Downloads are made as the matching Seerr user, so Seerr's approvals and limits apply. Jellyfin users who aren't in Seerr can't download until an admin imports them there or sets `SEERR_USER_ID`.
- Passwords go to Jellyfin and are not stored. The sign-in token is kept in `state.json`, and signing out ends it on every device.

## Reviews and ranking

- A rating is 0 to 5 stars in steps of a half, with an optional text. Titles you give 0 to 2 stars stop showing up in Discover, except in the top rows and in search.
- "Start ranking" on the Reviews page asks which of two titles you liked more until every reviewed title has its own place. There are no ties. You can stop halfway and go on later.
- Under Settings, anyone can link their public Letterboxd profile. New reviews and ratings come in every hour, with half stars. The feed only holds a person's latest entries, and entries without stars are skipped. Reviews written or changed here are never overwritten, and nothing is sent to Letterboxd.
- Ranking ignores your stars, so a 3-star title can end up above a 4-star one.

## Auto-delete

- It is off until you turn it on in Settings. Turning it on lists what is past the limit first.
- After you turn it on or change a limit, nothing goes before the notice period (7 days) is over. At most 10 titles go per day. You can change both.
- "Change expiry" on the Library page or in a title's details gives a title its own limit, or keeps it with "Never delete". Titles that anyone gave 4 or 5 stars are kept unless you change that.
- Deleting goes through Seerr, which removes the title and its files from Radarr or Sonarr. A show goes as a whole, not by season or episode.
- A show's added date is the day its newest episode file arrived, according to Sonarr, so new episodes restart its clock. A better version of an episode you already had doesn't. A show whose files Sonarr doesn't know is never deleted automatically. For movies the date comes from Seerr.
- Auto-delete skips titles that Seerr hasn't linked to Radarr or Sonarr.
- "Delete" on the Library page or in a title's details removes it from disk right away, after a confirmation. For titles that Seerr hasn't linked, it looks in Radarr or Sonarr itself, and then in Jellyfin. Deleting through Jellyfin only works if Jellyfin lets your account delete media. If the files are gone everywhere already, it only takes the title off Seerr's list.
- Torrents are not touched. To clear those up as well, set a seeding limit in your download client that stops them, and turn on "Remove Completed" for it in Radarr and Sonarr.
- If Seerr downloads titles from a watchlist automatically, take a deleted title off that watchlist, or Seerr will download it again.

## Single episodes

- "Episodes" next to a season in a show's details lists its episodes, so you can download only the ones you want. Ones that haven't aired yet download when they come out.
- Seerr only knows whole seasons, so single episodes go straight to Sonarr, with the folder and quality profile that Seerr's settings name. They don't show up as a request in Seerr.
- Only people whose show requests are approved automatically in Seerr can pick single episodes. Others can still ask for whole seasons. Someone who used up their limit for shows in Seerr can't pick episodes either, but picked episodes don't count toward it.
- A show that is new to your library through single episodes doesn't get new episodes by itself, unless an admin turns on "Get new episodes".

## New episodes

- It is on from the start. Every six hours it looks for episodes that air within a week and marks them as wanted in Sonarr, which downloads each one when it comes out. Episodes that were already out when it first saw a show are not fetched.
- It follows shows in your library. A show that was watched before but is gone now comes back with its next season, not halfway through one. "Watched" means that someone who signed in here played at least three episodes in Jellyfin, or that the show used to be in the library. A show that people only gave 0 to 2 stars is skipped.
- Turn a show off with "Get new episodes" on the Library page or in its details. In Sonarr this also sets "Monitor New Seasons" to "None" for that show and stops monitoring its later episodes.
- Sonarr picks the release, so the quality rule is a Sonarr quality profile. If a show uses a profile that allows less than 1080p, it is moved to one that doesn't when an episode is about to air. Sonarr may then also upgrade older episodes of that show that it still monitors.
- An episode without a file a day after it aired is searched for once more.

## Music

- Set `LIDARR_URL` and `LIDARR_API_KEY` to get a Music tab. The key is in Lidarr under Settings, General. Music goes straight to Lidarr, because Seerr only knows movies and shows.
- Lidarr downloads whole albums, not single songs. "Download" on an album adds only that album. "Download all albums" on an artist follows the metadata profile of your Lidarr root folder, which often leaves out singles, EPs and live albums. Those can still be downloaded one by one.
- New artists get the quality profile, metadata profile and tags that the root folder has in Lidarr. If Lidarr has several root folders, the first one it can use is taken. After "Download all albums", Lidarr also gets later albums if the root folder is set up that way.
- "Searching" means that Lidarr wants the album but has no file or download for it yet. It keeps looking by itself.
- Only people who can download both movies and shows without approval in Seerr can download music.
- The list of an artist's albums comes from MusicBrainz, and most album covers from its Cover Art Archive. This page's server asks for them, not your browser. MusicBrainz turns requests away when it is busy. They are tried again, and meanwhile the page shows the albums that Lidarr's search finds.
- Music isn't part of For You, reviews, My list or auto-delete.

## Download to this device

- "Download to this device" in the details of something in your Jellyfin library makes a smaller copy for a phone or laptop. The original stays as it is. You pick 4K, 1080p or 720p, one audio track and optionally one subtitle track. Only sizes that are smaller than the original show up.
- Each size is an estimate: the bitrate it aims for times the running time. A 2-hour movie comes to about 13 GB in 4K, 3 GB in 1080p and 1.5 GB in 720p. The video is HEVC with stereo AAC audio, in an MP4 file.
- Jellyfin does the converting. For that to be quick, set "Hardware acceleration" in Jellyfin under Dashboard, Playback, Transcoding, with "Enable hardware encoding" on and HEVC ticked under hardware decoding. For HDR movies, turn on tone mapping there too, or their colors look washed out. Without hardware acceleration a movie can take hours.
- Copies are made one at a time and kept for three days. You can leave the page while one is being made.
- While a copy is being made, Jellyfin keeps it in its transcode folder, and this page keeps up to twice its size in `copies` in its data folder. If Jellyfin's transcode folder is in memory, such as `/tmp` or `/dev/shm`, a 4K copy may not fit. Set `COPIES_DIR` to keep the copies somewhere else.
- Subtitles that are pictures, as on Blu-rays, are drawn into the video and can't be turned off.
- It needs a Jellyfin account that may download media and use video transcoding. Outside Docker it also needs `ffmpeg`.

## Download progress

Progress comes from the Radarr and Sonarr queues, which already follow your download client, such as qBittorrent, so there is nothing extra to set up. It updates every five seconds while something is downloading, and shows on posters, in a title's details, and at the top of the Library page. A torrent that you add to qBittorrent yourself, outside Radarr and Sonarr, doesn't show.

If the Library page says it can't use Radarr or Sonarr, set `RADARR_URL` or `SONARR_URL`. Until then it falls back to Seerr's own copy, which is up to a minute old.

## Where the top rows come from

- Netflix: its own weekly chart, for any country it publishes.
- Disney+, Prime Video, HBO Max, Apple TV+, Paramount+: the US charts from FlixPatrol, through public lists that one MDBList user (`snoak`) maintains.
- Hulu, Peacock: the same, through lists by the MDBList user `diimaan`.
- If a list goes away, the row shows that service's popular titles, and its heading says "Popular" instead of "Top". That order is worldwide, limited to what the service has in your country.

## Your data

Reviews, rankings, keep marks and settings are in the `discover-data` volume, in `state.json`. API keys stay on the server and are never sent to the browser.

Tests: `npm test`.
