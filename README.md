# Conny’s Photo Manager

A local, single-user photo browser for Windows. Run it on the computer that stores your photos. The catalog, previews, and collections stay on that computer.

## Run

Requires Node.js 24 or later, ImageMagick 7 (`magick`), FFmpeg (`ffprobe`), and Windows `tar.exe` on PATH. There are no npm dependencies to install.

```powershell
npm start
```

Open http://127.0.0.1:5173. To try the optional test importer, place your own media in a `test_photos` folder at the project root and run `npm run import:test` before starting the server. The test importer stages hard links when available and falls back to copies. It preserves the supplied test files. A hard-linked original shares its contents with the test file.

## Choose the library folder

From the project directory, run the following commands with your preferred folder path. Stop the server first if it is running.

```powershell
npm run library -- "D:\Family Photos"
npm start
```

The app remembers this folder across restarts. Run `npm run library` to see the effective location. Until you choose one, it uses the project's `library` folder. The `PHOTO_HOME` environment variable takes precedence over the saved location.

Choose an existing Conny’s Photo Manager library to open its catalog and collections, or a new folder to start an empty library. Switching locations leaves your previous library in place. To bring in loose photos, use the browser import or copy them into the selected library’s `Inbox`.

## Organize media

Drop files or folders into the library’s `Inbox`. Alternatively, use **Import media → Add files to inbox** to upload copies. When ready, select **Process inbox** in that dialog. The server runs one pass in the background while you browse, even if you close the tab. Files added after the pass collects its candidates wait for the next run. After checking that file size and modification time are stable, the organizer **moves** each supported file to `Photos/YYYY/MM/` within the library. Existing filenames receive a numeric suffix on collision. Copy very large files into a staging location first and move them into the inbox when complete.

Photos use the embedded capture timestamp when present. Videos use the container or stream creation timestamp. Dated filenames and finally file modification times provide fallbacks. Videos are archived alongside photos and excluded from the viewer. Image support depends on the codecs available in ImageMagick.

To choose a different port, set `PORT` before starting the server. Back up the entire library directory, including `catalog.sqlite`, with the server stopped. The catalog tracks organized originals by path, so keep their paths intact.

## Browse and collect

Use **← / →** to move between photos, **S** to toggle the current photo in the active collection, and **F** for full screen. **Fit** shows the entire photo. The loupe preloads its neighbors. Grid pages and a windowed filmstrip keep browser memory bounded. Preview files are generated on demand and cached on disk.

Use **+** beside the active collection to create a collection. Use the maker, model, and date filters to narrow the library. Open **Collections** to review a collection and use **Export originals** for a ZIP containing the original files at full resolution, grouped by year and month. ZIP creation temporarily uses disk space in the library cache.
