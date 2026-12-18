# Conny’s Photo Manager

A local, single-user photo browser for macOS and Windows. The catalog and browsing previews live on the computer running the server. Originals can live on a local disk or a network share.

## Run

Requires Node.js 24 or later, ImageMagick 7 (`magick`), FFmpeg (`ffprobe`), and `tar` with ZIP support on PATH. There are no npm dependencies to install.

```powershell
npm start
```

Open http://127.0.0.1:5173. To try the optional test importer, place your own media in a `test_photos` folder at the project root and run `npm run import:test` before starting the server. The test importer stages hard links when available and falls back to copies. It preserves the supplied test files. A hard-linked original shares its contents with the test file.

## Search photos

Search defaults to **Description**. To search by filename, choose **Filename** and enter all or part of a filename. Capitalization is ignored, and the results respect your current filters and collection. Filename search works without any model setup.

### Search by description

On Apple Silicon, use native arm64 Python 3.11. From the project directory, set up search once and start the server.

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements-search.txt
npm start
```

On Windows with an NVIDIA GPU and a CUDA 12.8-capable driver, install 64-bit Python 3.11 and run the following in PowerShell. [PyTorch CUDA wheels](https://pytorch.org/get-started/previous-versions/)

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install torch==2.11.0 --index-url https://download.pytorch.org/whl/cu128
.\.venv\Scripts\python.exe -m pip install -r requirements-search.txt
npm start
```

For CPU-only search, skip the NVIDIA-specific install command. To use an existing Python environment, set `SIGLIP_PYTHON` to its interpreter path before starting the server.

The first indexing pass downloads about 7.5 GB into the Hugging Face model cache. The worker uses half precision on NVIDIA GPUs through CUDA or on Apple Silicon through MPS, and processes one preview at a time. It uses the CPU when neither GPU backend is available. It logs the selected device at startup and releases the model after 15 idle minutes by default. In **Settings**, change **Unload description search model after** to 5, 30, or 60 idle minutes, or choose **Keep loaded** to leave the model in memory once it loads. The timeout applies as soon as you save and is stored in the library catalog. Photos and search descriptions stay on your computer. [Google’s SigLIP 2 Giant 384 model](https://huggingface.co/google/siglip2-giant-opt-patch16-384)

Existing and newly imported photos are indexed in the background. Select **Description** to see indexing progress beside the search field. Completed embeddings persist in the library catalog across restarts. Enter a description such as **a dog running at the beach** to see up to 100 photos ranked by similarity within your current filters or collection. You can search during indexing and submit the description again to include newly indexed photos. Select **Clear** to resume chronological browsing.

## Choose the library folder

From the project directory, run the following commands with your preferred folder path. Stop the server first if it is running.

```powershell
npm run library -- "D:\Family Photos"
npm start
```

The app remembers this folder across restarts. Run `npm run library` to see the effective location. Until you choose one, it uses the project's `library` folder. The `PHOTO_HOME` environment variable takes precedence over the saved location.

Choose an existing local Conny’s Photo Manager library to open its catalog and collections, or a new folder to start an empty library. Switching locations leaves your previous library in place. To bring in loose photos, use the browser import or copy them into the selected media folder’s `Inbox`.

### Keep media on a network share

Choose a local folder for the catalog and use `--media` for the folder that holds `Inbox`, `Photos`, and `Bin`. Use a separate local catalog folder for each media library.

```powershell
npm run library -- "D:\Family Photo Catalog" --media "\\nas\photos\Family Photos"
npm start
```

On macOS, pass the share’s mounted path, such as `/Volumes/Photos/Family Photos`. For environment-based configuration, set `PHOTO_HOME` to the local folder and `PHOTO_MEDIA_HOME` to the media folder together. `PHOTO_HOME` by itself uses that folder for both.

To reopen an existing library from a share, stop every running copy of the app. Copy `catalog.sqlite` and its `catalog.sqlite-wal` file if present from the old library to a new, empty local catalog folder. Then run the command above with the original share folder as `--media`. This preserves the collection and Bin records in the catalog. Start the app and check them before retiring the old catalog copy.

## Organize media

Drop files or folders into the library’s `Inbox`. Alternatively, use **Import media → Add files to inbox** to upload copies. When ready, select **Process inbox** in that dialog. The server runs one pass in the background while you browse, even if you close the tab. Files added after the pass collects its candidates wait for the next run. After checking that file size and modification time are stable, the organizer **moves** each supported file to `Photos/YYYY/MM/` within the library. Existing filenames receive a numeric suffix on collision. Copy very large files into a staging location first and move them into the inbox when complete.

If a photo or video already exists byte for byte in the library, the organizer moves the incoming copy out of `Inbox` into `Duplicates`, beside `Inbox`. The import dialog shows how many copies were set aside and where to find them. Files with different contents import separately, even if the names match.

The next pass retries interrupted imports alongside new files. The import dialog links to a report listing every issue from the latest pass. If an older interrupted import has only a destination file and its identity cannot be verified, it remains pending. Recover the inbox original from backup when available and process the inbox again.

Photos use the embedded capture timestamp when present. Videos use the container or stream creation timestamp. Dated filenames and finally file modification times provide fallbacks. Videos are archived alongside photos and excluded from the viewer. Image support depends on the codecs available in ImageMagick.

To choose a different port, set `PORT` before starting the server. With the server stopped, back up the local library directory containing `catalog.sqlite` and the media directory if you configured one separately. The catalog tracks organized originals by path, so keep their paths within the media directory intact.

## Browse and collect

Use **← / →** to move between photos, **S** to toggle the current photo in the active collection, and **F** for full screen. **Fit** shows the entire photo. The viewer shows the filmstrip thumbnail while a 960-pixel preview loads and preloads the adjacent photos at that size. After you pause for 300 milliseconds, it loads a sharper preview up to 1920 pixels on the long edge. Grid pages and a windowed filmstrip keep browser memory bounded.

Browsing previews are prepared in the background for existing photos at startup and for new photos during import. On Windows, previews are cached per library under `%LOCALAPPDATA%\ConnysPhotoManager\previews`. The cache can be deleted with the server stopped and will rebuild as you browse and during background processing.

Use **+** beside the active collection to create a collection. Use the camera, year, and month filters to narrow the library. Choose a label from **All labels** to show only photos with that label. Open **Collections** to review a collection and use **Export originals** to download the full-resolution originals in a single ZIP with no subfolders. Photos with duplicate filenames receive a numeric suffix. ZIP creation temporarily uses disk space in the library cache.

Open **Collections → Manage collections** to create, rename, or delete collections. Keep at least one collection for starring photos. Deleting a collection leaves its photos in the library. To remove photos from the collection you’re viewing, use **Remove from collection** in Loupe or after selecting photos in Grid.

In **Grid**, click photos to select or deselect them, Shift-click to select a range on the current page, and double-click to open **Loupe**. With a tile focused, use **Space** to select it or **Enter** to open it. Selections carry across grid pages. Choose **Edit labels** to add or remove labels on the selected photos, or use the same button in Loupe for the current photo.

Use **Manage labels** to create, rename, or delete catalog labels. To find labeled photos, choose **Label** in the search menu and enter all or part of a label name. Label search ignores capitalization and respects your current filters and collection.

To label photos in bulk, open **Manage labels → Import labels from CSV**, enter a new or existing label name, choose the UTF-8 CSV, and select **Apply label**. Use one full filename per row, including the extension. You can include a `filename` header. Put filenames containing commas or quotes in double quotes and double any quotes inside them. The import ignores capitalization, applies the label to every matching photo outside the Bin, and lists filenames it could not match.

## Delete photos

With a photo open in **Loupe** or full screen, press **Delete** (the forward-delete key) to move it to the Bin. On a Mac keyboard with only a backspace-style Delete key, use **Fn + Delete**. You can also choose **Move to Bin** in the photo details. The next photo takes its place so you can continue sorting.

Open **Bin** to review discarded photos. **Restore** returns a photo to its original folder and collections. When you’re done, select **Empty Bin** and confirm to permanently delete all binned originals from the library.
